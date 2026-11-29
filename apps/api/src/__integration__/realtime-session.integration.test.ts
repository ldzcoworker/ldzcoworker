// =============================================================================
// INTEGRATION — Realtime session revocation (P29-1a audit)
// =============================================================================
// A revoked session must not keep receiving organization events. Sockets are
// closed on logout/revoke-all/password change and revalidated for membership
// removal. Real MongoDB, real HTTP + WebSocket server, real ws client.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import WebSocket from 'ws';
import { connectTestDb, disconnectTestDb, clearTestDb } from '../test-utils/db.js';
import { httpRequest, extractRefreshCookie } from '../test-utils/http.js';
import { createServer } from '../server.js';
import {
  attachRealtimeServer,
  revalidateRealtimeSessions,
  getRealtimeSessionCount,
  __resetRealtimeForTests,
  REALTIME_SESSION_REVOKED_CODE,
} from '../realtime/ws-server.js';
import { OrgMembershipModel } from '@ai-coworker/database';

const PASSWORD = 'Password123!';
let httpServer: HttpServer;
let baseUrl: string;
let wsUrl: string;

async function registerUser(prefix: string) {
  const email = `${prefix}-${Date.now()}-${Math.floor(Math.random() * 10000)}@ws.test`;
  const result = await httpRequest(
    { baseUrl, close: async () => undefined },
    '/api/v1/auth/register',
    { body: { email, password: PASSWORD, name: 'WS', organizationName: `WS Org ${Date.now()}` } }
  );
  expect(result.status).toBe(201);
  return {
    email,
    accessToken: result.body.data.accessToken as string,
    refreshCookie: extractRefreshCookie(result.setCookie)!,
    userId: result.body.data.user.id as string,
    organizationId: result.body.data.organizations[0].id as string,
  };
}

interface Socket {
  ws: WebSocket;
  close: Promise<{ code: number }>;
}

async function connectAndSubscribe(token: string, organizationId: string): Promise<Socket> {
  const ws = new WebSocket(`${wsUrl}/ws?token=${encodeURIComponent(token)}`);

  const closed = new Promise<{ code: number }>((resolve) => {
    ws.once('close', (code) => resolve({ code }));
  });

  // Attach the message handler before the server can send 'ready'.
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('websocket subscribe timeout')), 10_000);
    let subscribed = false;

    ws.on('message', (raw) => {
      const message = JSON.parse(raw.toString()) as { type: string };
      if (message.type === 'ready' && !subscribed) {
        subscribed = true;
        ws.send(JSON.stringify({ type: 'subscribe', organizationId }));
      }
      if (message.type === 'subscribed') {
        clearTimeout(timer);
        resolve();
      }
    });
    ws.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

  return { ws, close: closed };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('INTEGRATION: realtime session revocation', () => {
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

  it('revoke-all closes live sockets with the session-revoked code', async () => {
    const user = await registerUser('ws-revoke-all');
    const socket = await connectAndSubscribe(user.accessToken, user.organizationId);
    expect(getRealtimeSessionCount()).toBe(1);

    const revoked = await httpRequest(
      { baseUrl, close: async () => undefined },
      '/api/v1/auth/sessions/revoke-all',
      { token: user.accessToken }
    );
    expect(revoked.status).toBe(200);

    await expect(socket.close).resolves.toEqual({ code: REALTIME_SESSION_REVOKED_CODE });
    expect(getRealtimeSessionCount()).toBe(0);
  });

  it('logout closes only the current session socket', async () => {
    const user = await registerUser('ws-logout');
    const login = await httpRequest(
      { baseUrl, close: async () => undefined },
      '/api/v1/auth/login',
      { body: { email: user.email, password: PASSWORD } }
    );
    const secondToken = login.body.data.accessToken as string;

    const first = await connectAndSubscribe(user.accessToken, user.organizationId);
    const second = await connectAndSubscribe(secondToken, user.organizationId);

    const loggedOut = await httpRequest(
      { baseUrl, close: async () => undefined },
      '/api/v1/auth/logout',
      { token: user.accessToken, cookie: user.refreshCookie }
    );
    expect(loggedOut.status).toBe(200);

    await expect(first.close).resolves.toEqual({ code: REALTIME_SESSION_REVOKED_CODE });
    await wait(150);
    expect(second.ws.readyState).toBe(WebSocket.OPEN);

    second.ws.close();
  });

  it('password change closes all of the user\'s sockets', async () => {
    const user = await registerUser('ws-password');
    const socket = await connectAndSubscribe(user.accessToken, user.organizationId);

    const changed = await httpRequest(
      { baseUrl, close: async () => undefined },
      '/api/v1/auth/change-password',
      {
        token: user.accessToken,
        body: { currentPassword: PASSWORD, newPassword: 'NewPassword123!' },
      }
    );
    expect(changed.status).toBe(200);

    await expect(socket.close).resolves.toEqual({ code: REALTIME_SESSION_REVOKED_CODE });
  });

  it('membership removal closes the socket on revalidation', async () => {
    const user = await registerUser('ws-membership');
    const socket = await connectAndSubscribe(user.accessToken, user.organizationId);

    await OrgMembershipModel.deleteMany({ userId: user.userId });

    const result = await revalidateRealtimeSessions();
    expect(result.checked).toBe(1);
    expect(result.closed).toBe(1);

    await expect(socket.close).resolves.toEqual({ code: REALTIME_SESSION_REVOKED_CODE });
    expect(getRealtimeSessionCount()).toBe(0);
  });

  it('revalidation keeps a valid membership connection open', async () => {
    const user = await registerUser('ws-valid');
    const socket = await connectAndSubscribe(user.accessToken, user.organizationId);

    const result = await revalidateRealtimeSessions();
    expect(result.closed).toBe(0);
    await wait(150);
    expect(socket.ws.readyState).toBe(WebSocket.OPEN);

    socket.ws.close();
  });
});
