// =============================================================================
// INTEGRATION — Edge hardening (P29-1b): WS handshake/limits, distributed
// rate limiting, audit RBAC, sensitive-session guard.
// =============================================================================

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import express from 'express';
import WebSocket from 'ws';
import { randomUUID } from 'node:crypto';
import { AuditLogModel, TaskModel, ApprovalModel } from '@ai-coworker/database';
import { connectTestDb, disconnectTestDb, clearTestDb } from '../test-utils/db.js';
import { httpRequest, extractRefreshCookie } from '../test-utils/http.js';
import { createServer } from '../server.js';
import {
  attachRealtimeServer,
  __resetRealtimeForTests,
  REALTIME_SESSION_REVOKED_CODE,
  REALTIME_POLICY_VIOLATION_CODE,
  REALTIME_FORBIDDEN_CODE,
} from '../realtime/ws-server.js';
import { createRateLimitMiddleware, type RateLimitPolicy } from '../lib/rate-limit.js';
import { getRedisClient } from '../lib/redis.js';
import {
  configureSecurityChannel,
  publishSecurityEvent,
  __resetSecurityChannelForTests,
} from '../realtime/security-channel.js';
import { applyRealtimeSecurityEvent } from '../realtime/ws-server.js';
import { verifyRefreshPayload } from '../services/session.service.js';

const PASSWORD = 'Password123!';
let httpServer: HttpServer;
let baseUrl: string;
let wsUrl: string;

function registerBody(prefix: string) {
  return {
    email: `${prefix}-${Date.now()}-${Math.floor(Math.random() * 10000)}@edge.test`,
    password: PASSWORD,
    name: 'Edge',
    organizationName: `Edge Org ${Date.now()}`,
  };
}

async function register(prefix: string) {
  const body = registerBody(prefix);
  const result = await httpRequest({ baseUrl, close: async () => undefined }, '/api/v1/auth/register', {
    body,
  });
  expect(result.status).toBe(201);
  return {
    body,
    email: body.email,
    accessToken: result.body.data.accessToken as string,
    refreshCookie: extractRefreshCookie(result.setCookie)!,
    userId: result.body.data.user.id as string,
    organizationId: result.body.data.organizations[0].id as string,
  };
}

interface SocketResult {
  ws: WebSocket;
  closed: Promise<{ code: number }>;
}

function connect(options: { token?: string; origin?: string | null; headerOrigin?: string } = {}): Promise<SocketResult> {
  const url = options.token
    ? `${wsUrl}/ws?token=${encodeURIComponent(options.token)}`
    : `${wsUrl}/ws`;
  const ws = new WebSocket(url, {
    ...(options.headerOrigin ? { headers: { Origin: options.headerOrigin } } : {}),
  });
  const closed = new Promise<{ code: number }>((resolve) => {
    ws.once('close', (code) => resolve({ code }));
  });
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve({ ws, closed }));
    ws.once('unexpected-response', (_req, res) => reject(new Error(`http_${res.statusCode}`)));
    ws.once('error', (error) => reject(error));
  });
}

async function authenticate(socket: WebSocket, token: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ready timeout')), 5000);
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString()) as { type: string };
      if (message.type === 'ready') {
        clearTimeout(timer);
        resolve();
      }
    });
    socket.send(JSON.stringify({ type: 'auth', token }));
  });
}

function policy(overrides: Partial<RateLimitPolicy> = {}): RateLimitPolicy {
  return {
    name: 'auth-login',
    max: 3,
    windowMs: 60_000,
    failClosed: true,
    ...overrides,
  };
}

async function startLimiterApp(options: {
  policy: RateLimitPolicy;
  identity: string;
  client?: { eval: (s: string, n: number, ...args: (string | number)[]) => Promise<unknown> };
}): Promise<{ url: string; close: () => Promise<void> }> {
  const app = express();
  app.use(
    createRateLimitMiddleware(options.policy, {
      identity: () => options.identity,
      ignoreEnabledFlag: true,
      ...(options.client ? { client: options.client } : {}),
    })
  );
  app.get('/limited', (_req, res) => res.json({ ok: true }));
  app.use((err: { statusCode?: number; code?: string; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.statusCode ?? 500).json({ error: { code: err.code ?? 'ERROR', message: err.message } });
  });

  const server = createHttpServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/limited`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('INTEGRATION: P29-1b edge hardening', () => {
  beforeAll(async () => {
    await connectTestDb();
    const app = createServer();
    httpServer = createHttpServer(app);
    attachRealtimeServer(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const address = httpServer.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
    wsUrl = `ws://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    __resetRealtimeForTests();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await disconnectTestDb();
  });

  beforeEach(async () => {
    __resetRealtimeForTests();
    await clearTestDb();
  });

  // ---------------------------------------------------------------------------
  // WebSocket handshake
  // ---------------------------------------------------------------------------

  it('rejects a foreign Origin before upgrade (403)', async () => {
    await expect(
      connect({ headerOrigin: 'https://evil.example.com' })
    ).rejects.toThrow('http_403');
  });

  it('rejects a malformed Origin before upgrade (403)', async () => {
    await expect(connect({ headerOrigin: 'not a url' })).rejects.toThrow('http_403');
  });

  it('rejects an invalid first-message token (4001) and never sends ready', async () => {
    const socket = await connect();
    const ready = new Promise<boolean>((resolve) => {
      socket.ws.on('message', (raw) => {
        const message = JSON.parse(raw.toString()) as { type: string };
        if (message.type === 'ready') resolve(true);
      });
      setTimeout(() => resolve(false), 500);
    });
    socket.ws.send(JSON.stringify({ type: 'auth', token: 'not-a-jwt' }));
    await expect(socket.closed).resolves.toEqual({ code: REALTIME_SESSION_REVOKED_CODE });
    await expect(ready).resolves.toBe(false);
  });

  it('closes a connection that never authenticates (auth timeout)', async () => {
    const socket = await connect();
    await expect(socket.closed).resolves.toEqual({ code: REALTIME_SESSION_REVOKED_CODE });
  });

  it('enforces the inbound payload limit (64 KiB → 1009)', async () => {
    const user = await register('payload');
    const socket = await connect();
    await authenticate(socket.ws, user.accessToken);

    socket.ws.send('x'.repeat(70_000));
    const code = await Promise.race([
      socket.closed.then((c) => c.code),
      new Promise<number>((resolve) => setTimeout(() => resolve(0), 5000)),
    ]);
    expect(code).toBe(1009);
  });

  it('enforces the per-connection message rate (1008)', async () => {
    const user = await register('rate');
    const socket = await connect();
    await authenticate(socket.ws, user.accessToken);

    for (let i = 0; i < 6; i += 1) {
      socket.ws.send(JSON.stringify({ type: 'ping' }));
    }
    await expect(socket.closed).resolves.toEqual({
      code: REALTIME_POLICY_VIOLATION_CODE,
    });
  });

  it('applies a distributed revocation locally before Pub/Sub delivery', async () => {
    const user = await register('local-first');
    const socket = await connect();
    await authenticate(socket.ws, user.accessToken);

    const rawRefreshToken = user.refreshCookie.replace('refreshToken=', '');
    const sid = verifyRefreshPayload(rawRefreshToken).sid!;
    configureSecurityChannel({
      apply: applyRealtimeSecurityEvent,
      revalidate: async () => undefined,
    });

    await publishSecurityEvent({
      type: 'session.revoked',
      userId: user.userId,
      sessionId: sid,
    });

    await expect(socket.closed).resolves.toEqual({
      code: REALTIME_SESSION_REVOKED_CODE,
    });

    await __resetSecurityChannelForTests();
  });

  it('enforces the per-user connection cap', async () => {
    const user = await register('cap');
    const first = await connect();
    await authenticate(first.ws, user.accessToken);
    const second = await connect();
    await authenticate(second.ws, user.accessToken);

    const third = await connect();
    // Rejected by the per-user cap before 'ready'; the socket closes with 4003.
    third.ws.send(JSON.stringify({ type: 'auth', token: user.accessToken }));
    await expect(third.closed).resolves.toEqual({ code: REALTIME_FORBIDDEN_CODE });

    first.ws.close();
    second.ws.close();
  });

  // ---------------------------------------------------------------------------
  // Distributed rate limiting
  // ---------------------------------------------------------------------------

  it('returns 429 with Retry-After above the threshold', async () => {
    const app = await startLimiterApp({ policy: policy(), identity: `seq-${randomUUID()}` });
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const response = await fetch(app.url);
      statuses.push(response.status);
      if (i === 3) {
        expect(response.headers.get('retry-after')).toBeTruthy();
        const body = (await response.json()) as { error: { code: string } };
        expect(body.error.code).toBe('RATE_LIMITED');
      }
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
    await app.close();
  });

  it('never exceeds the threshold under concurrency', async () => {
    const app = await startLimiterApp({
      policy: policy({ max: 3 }),
      identity: `concurrent-${randomUUID()}`,
    });
    const responses = await Promise.all(Array.from({ length: 10 }, () => fetch(app.url)));
    const ok = responses.filter((r) => r.status === 200).length;
    const limited = responses.filter((r) => r.status === 429).length;
    expect(ok).toBe(3);
    expect(limited).toBe(7);
    await app.close();
  });

  it('shares the limit between independent limiter instances (multi-instance)', async () => {
    const identity = `shared-${randomUUID()}`;
    const a = await startLimiterApp({ policy: policy({ max: 2 }), identity });
    const b = await startLimiterApp({ policy: policy({ max: 2 }), identity });

    expect((await fetch(a.url)).status).toBe(200);
    expect((await fetch(b.url)).status).toBe(200);
    expect((await fetch(a.url)).status).toBe(429);
    expect((await fetch(b.url)).status).toBe(429);

    await a.close();
    await b.close();
  });

  it('fails closed with 503 when Redis is unavailable for a critical policy', async () => {
    const app = await startLimiterApp({
      policy: policy(),
      identity: `down-${randomUUID()}`,
      client: { eval: async () => Promise.reject(new Error('ECONNREFUSED')) },
    });
    const response = await fetch(app.url);
    expect(response.status).toBe(503);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe('LIMITER_UNAVAILABLE');
    await app.close();
  });

  it('fails open only for the explicit non-critical policy', async () => {
    const app = await startLimiterApp({
      policy: policy({ name: 'api-read', failClosed: false }),
      identity: `read-${randomUUID()}`,
      client: { eval: async () => Promise.reject(new Error('ECONNREFUSED')) },
    });
    expect((await fetch(app.url)).status).toBe(200);
    await app.close();
  });

  it('uses real Redis and resets after the window', async () => {
    const redis = getRedisClient();
    await expect(redis.ping()).resolves.toBe('PONG');
    const app = await startLimiterApp({
      policy: policy({ max: 1, windowMs: 1200 }),
      identity: `window-${randomUUID()}`,
    });
    expect((await fetch(app.url)).status).toBe(200);
    expect((await fetch(app.url)).status).toBe(429);
    await new Promise((resolve) => setTimeout(resolve, 1300));
    expect((await fetch(app.url)).status).toBe(200);
    await app.close();
  });

  // ---------------------------------------------------------------------------
  // Audit query RBAC + sensitive session guard
  // ---------------------------------------------------------------------------

  it('audit API: admin reads own org, pagination clamped, other orgs denied', async () => {
    const owner = await register('audit-owner');
    const other = await register('audit-other');

    await AuditLogModel.create({
      organizationId: owner.organizationId,
      userId: owner.userId,
      action: 'approval.approved',
      targetType: 'approval',
      targetId: 'a1',
      metadata: { tool: 'filesystem.write' },
      createdAt: new Date(),
    });
    await AuditLogModel.create({
      organizationId: other.organizationId,
      userId: other.userId,
      action: 'approval.approved',
      createdAt: new Date(),
    });

    const own = await httpRequest(
      { baseUrl, close: async () => undefined },
      `/api/v1/organizations/${owner.organizationId}/audit?action=approval.approved&limit=999`,
      { method: 'GET', token: owner.accessToken }
    );
    expect(own.status).toBe(200);
    expect(own.body.data).toHaveLength(1);
    expect(own.body.pagination.limit).toBeLessThanOrEqual(100);

    const cross = await httpRequest(
      { baseUrl, close: async () => undefined },
      `/api/v1/organizations/${owner.organizationId}/audit`,
      { method: 'GET', token: other.accessToken }
    );
    expect([403, 404]).toContain(cross.status);
  });

  it('audit API: a non-admin member is denied', async () => {
    const owner = await register('audit-member-owner');
    const memberBody = registerBody('audit-member');
    await httpRequest({ baseUrl, close: async () => undefined }, '/api/v1/auth/register', {
      body: memberBody,
    });
    const login = await httpRequest(
      { baseUrl, close: async () => undefined },
      '/api/v1/auth/login',
      { body: { email: memberBody.email, password: PASSWORD } }
    );
    const memberToken = login.body.data.accessToken as string;

    const { OrgMembershipModel } = await import('@ai-coworker/database');
    const memberUser = await (await import('@ai-coworker/database')).UserModel.findOne({
      email: memberBody.email,
    });
    await OrgMembershipModel.create({
      organizationId: owner.organizationId,
      userId: memberUser!._id,
      role: 'member',
    });

    const denied = await httpRequest(
      { baseUrl, close: async () => undefined },
      `/api/v1/organizations/${owner.organizationId}/audit`,
      { method: 'GET', token: memberToken }
    );
    expect(denied.status).toBe(403);
  });

  it('sensitive endpoint denies an access token whose session was revoked by logout', async () => {
    const owner = await register('guard');
    const logout = await httpRequest(
      { baseUrl, close: async () => undefined },
      '/api/v1/auth/logout',
      { token: owner.accessToken, cookie: owner.refreshCookie }
    );
    expect(logout.status).toBe(200);

    const audit = await httpRequest(
      { baseUrl, close: async () => undefined },
      `/api/v1/organizations/${owner.organizationId}/audit`,
      { method: 'GET', token: owner.accessToken }
    );
    expect(audit.status).toBe(401);
    expect(audit.body.error.code).toBe('SESSION_REVOKED');
  });

  it('approval decisions generate an audit record', async () => {
    const owner = await register('approval-audit');
    const task = await TaskModel.create({
      organizationId: owner.organizationId,
      createdBy: owner.userId,
      title: 'Audit approval task',
      description: 'test',
      status: 'running',
      priority: 'normal',
      executionMode: 'manual',
      assignedEmployeeId: randomUUID().replace(/-/g, '').slice(0, 24),
      startedAt: new Date(),
    });
    const approval = await ApprovalModel.create({
      organizationId: owner.organizationId,
      taskId: task._id,
      sessionId: randomUUID().replace(/-/g, '').slice(0, 24),
      employeeId: randomUUID().replace(/-/g, '').slice(0, 24),
      toolName: 'filesystem.write',
      toolVersion: '1.0.0',
      toolCallId: 'call-audit',
      arguments: { path: 'a.txt' },
      riskLevel: 'write_reversible',
      reason: 'test',
      status: 'pending',
      requestedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });

    // The route is exercised through the real HTTP surface with the owner token.
    const decided = await httpRequest(
      { baseUrl, close: async () => undefined },
      `/api/v1/organizations/${owner.organizationId}/approvals/${approval._id.toString()}/reject`,
      { token: owner.accessToken, body: { note: 'denied' } }
    );
    expect([200, 409]).toContain(decided.status);

    expect(
      await AuditLogModel.countDocuments({
        organizationId: owner.organizationId,
        action: 'approval.rejected',
      })
    ).toBe(1);
  });
});
