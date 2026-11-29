// =============================================================================
// WebSocket Gateway — Authenticated, Organization-Scoped, Bounded (P29-1b)
// =============================================================================
// Handshake hardening: strict Origin allowlist before upgrade, IP upgrade rate
// limit (Redis, fail-closed), first-message authentication (query-token
// compatibility window), connection caps, payload cap, message rate, idle
// timeout and outbound backpressure.
//
// Session revocation: local close + distributed security-channel events, with
// periodic authoritative revalidation as the fallback for missed Pub/Sub
// messages.

import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import type { WsClientMessage, JwtPayload } from '@ai-coworker/shared';
import { getEnvConfig } from '@ai-coworker/config';
import { verifyAccessToken } from '../services/auth.service.js';
import { OrgMembershipModel, listEventsAfter } from '@ai-coworker/database';
import { RealtimeBroadcaster } from './broadcaster.js';
import {
  authenticateConnection,
  RealtimeAuthError,
  type AuthenticatedConnection,
} from './authorization.js';
import { evaluateRequestOrigin } from '../middleware/origin.middleware.js';
import { consumeWsUpgradeLimit } from '../lib/rate-limit.js';
import {
  wsConnectionsActive,
  wsUpgradeFailures,
  wsDisconnects,
  wsMessages,
} from '../observability/metrics.js';
import type { RealtimeSecurityEvent } from './security-channel.js';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('realtime');

export const REALTIME_SESSION_REVOKED_CODE = 4001;
export const REALTIME_FORBIDDEN_CODE = 4003;
export const REALTIME_POLICY_VIOLATION_CODE = 1008;
export const REALTIME_BACKPRESSURE_CODE = 4008;

interface RealtimeSessionEntry {
  clientId: string;
  ws: WebSocket;
  token: string;
  userId: string;
  sid?: string;
  organizationId?: string;
  ip: string;
  connection: AuthenticatedConnection;
  lastActivityAt: number;
  lastRevalidatedAt: number;
  rateWindowStart: number;
  rateCount: number;
}

interface PendingAuth {
  ws: WebSocket;
  ip: string;
  timer: ReturnType<typeof setTimeout>;
}

interface AuthenticatedSocket {
  connection: AuthenticatedConnection;
  payload: JwtPayload;
}

const sessions = new Map<string, RealtimeSessionEntry>();
const pending = new Map<WebSocket, PendingAuth>();
const counters = {
  ip: new Map<string, number>(),
  user: new Map<string, number>(),
  org: new Map<string, number>(),
};

let broadcasterSingleton: RealtimeBroadcaster | null = null;

export function getBroadcaster(): RealtimeBroadcaster {
  broadcasterSingleton ??= new RealtimeBroadcaster();
  return broadcasterSingleton;
}

function wsAllowedOrigins(): string[] {
  const config = getEnvConfig();
  const origins: string[] = [];
  if (config.PUBLIC_APP_URL) origins.push(config.PUBLIC_APP_URL);
  if (config.WS_ALLOWED_ORIGINS) {
    origins.push(...config.WS_ALLOWED_ORIGINS.split(',').map((v) => v.trim()).filter(Boolean));
  }
  if (config.NODE_ENV !== 'production') {
    origins.push('http://localhost:5173', 'http://127.0.0.1:5173');
  }
  return origins;
}

function clientIp(request: IncomingMessage): string {
  const config = getEnvConfig();
  if (config.TRUST_PROXY !== 'false') {
    const forwarded = request.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.length > 0) {
      return forwarded.split(',')[0]!.trim();
    }
  }
  return request.socket.remoteAddress ?? 'unknown';
}

function rejectUpgrade(
  socket: Duplex,
  status: number,
  reason: string,
  headers: Record<string, string> = {}
): void {
  const headerLines = Object.entries(headers)
    .map(([key, value]) => `${key}: ${value}\r\n`)
    .join('');
  socket.write(`HTTP/1.1 ${status} ${reason}\r\n${headerLines}Connection: close\r\n\r\n`);
  socket.destroy();
}

/** Verify the token and load memberships, preserving the decoded payload. */
async function authenticateToken(token: string): Promise<AuthenticatedSocket> {
  let payload: JwtPayload | null = null;

  const connection = await authenticateConnection(
    token,
    async (raw) => {
      payload = await verifyAccessToken(raw);
      return { userId: payload.sub, email: payload.email };
    },
    async (userId) => {
      const memberships = await OrgMembershipModel.find({ userId })
        .select('organizationId')
        .lean();
      return memberships.map((m) => m.organizationId.toString());
    }
  );

  if (!payload) throw new RealtimeAuthError('Invalid or expired token', 'UNAUTHORIZED');
  return { connection, payload: payload as JwtPayload };
}

export function attachRealtimeServer(httpServer: HttpServer): WebSocketServer {
  const config = getEnvConfig();

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: config.WS_MAX_PAYLOAD_BYTES,
  });

  httpServer.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', 'http://localhost');

    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }

    // 1. Origin policy before any authentication work.
    const origin = evaluateRequestOrigin(
      request.headers.origin,
      request.headers.referer,
      wsAllowedOrigins()
    );
    const missingOriginAllowed =
      origin.reason === 'ORIGIN_REQUIRED' && config.NODE_ENV !== 'production';

    if (!origin.ok && !missingOriginAllowed) {
      logger.warn({ reason: origin.reason }, 'Rejected websocket upgrade: origin');
      wsUpgradeFailures.inc({ reason: 'origin' });
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }

    const ip = clientIp(request);

    // 2. Distributed IP upgrade rate limit (fail-closed).
    void consumeWsUpgradeLimit(ip)
      .then((limit) => {
        if (!limit.allowed) {
          wsUpgradeFailures.inc({ reason: limit.unavailable ? 'limiter_unavailable' : 'rate_limited' });
          rejectUpgrade(socket, limit.unavailable ? 503 : 429, 'Too Many Requests', {
            ...(limit.unavailable ? {} : { 'Retry-After': String(limit.retryAfterSeconds) }),
          });
          return;
        }

        const queryToken = url.searchParams.get('token') ?? undefined;
        const authMode = config.WS_AUTH_MODE;
        const allowQuery = authMode === 'query' || authMode === 'both';
        const allowMessage = authMode === 'message' || authMode === 'both';

        if (queryToken && allowQuery) {
          void authenticateToken(queryToken)
            .then((authenticated) => {
              if (!admitWithinCaps(authenticated, ip)) {
                rejectUpgrade(socket, 429, 'Too Many Requests');
                return;
              }
              wss.handleUpgrade(request, socket, head, (ws) => {
                registerClient(ws, authenticated, queryToken, ip);
              });
            })
            .catch((error: unknown) => {
              const code = error instanceof RealtimeAuthError ? error.code : 'UNAUTHORIZED';
              logger.warn({ code, authMode: 'query' }, 'Rejected realtime connection');
              wsUpgradeFailures.inc({ reason: 'auth_failed' });
              rejectUpgrade(socket, 401, 'Unauthorized');
            });
          return;
        }

        if (!queryToken && allowMessage) {
          acceptPending(wss, request, socket, head, ip);
          return;
        }

        logger.warn({ authMode }, 'Rejected websocket upgrade: no acceptable credentials');
        wsUpgradeFailures.inc({ reason: 'no_credentials' });
        rejectUpgrade(socket, 401, 'Unauthorized');
      })
      .catch(() => {
        logger.error('Websocket upgrade admission failed');
        rejectUpgrade(socket, 503, 'Service Unavailable');
      });
  });

  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const entry of [...sessions.values()]) {
      const socket = entry.ws as WebSocket & { isAlive?: boolean };
      if (now - entry.lastActivityAt > config.WS_IDLE_TIMEOUT_MS) {
        closeEntry(entry, REALTIME_POLICY_VIOLATION_CODE, 'idle_timeout');
        continue;
      }
      if (socket.isAlive === false) {
        cleanupSession(entry.clientId, entry);
        socket.terminate();
        continue;
      }
      socket.isAlive = false;
      try {
        socket.ping();
      } catch {
        /* ignore */
      }
    }
  }, config.WS_HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  const revalidation = setInterval(() => {
    void revalidateRealtimeSessions().catch((error) => {
      logger.error({ err: (error as Error).message }, 'Realtime session revalidation failed');
    });
  }, config.WS_SESSION_REVALIDATE_MS);
  revalidation.unref?.();

  wss.on('close', () => {
    clearInterval(heartbeat);
    clearInterval(revalidation);
    __resetRealtimeForTests();
  });

  return wss;
}

function acceptPending(
  wss: WebSocketServer,
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  ip: string
): void {
  const config = getEnvConfig();
  if (pending.size >= config.WS_MAX_PENDING_AUTH) {
    wsUpgradeFailures.inc({ reason: 'pending_cap' });
    rejectUpgrade(socket, 503, 'Service Unavailable');
    return;
  }

  wss.handleUpgrade(request, socket, head, (ws) => {
    const connectionId = randomUUID();
    const timer = setTimeout(() => {
      logger.warn({ connectionId }, 'Websocket auth timeout');
      wsUpgradeFailures.inc({ reason: 'auth_timeout' });
      try {
        ws.close(REALTIME_SESSION_REVOKED_CODE, 'auth_timeout');
      } catch {
        ws.terminate();
      }
    }, config.WS_AUTH_TIMEOUT_MS);
    timer.unref?.();

    pending.set(ws, { ws, ip, timer });

    const clearPending = () => {
      const entry = pending.get(ws);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(ws);
      }
    };

    ws.once('message', (raw) => {
      const entry = pending.get(ws);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(ws);

      let message: { type?: string; token?: string };
      try {
        message = JSON.parse(raw.toString()) as { type?: string; token?: string };
      } catch {
        ws.close(REALTIME_SESSION_REVOKED_CODE, 'auth_required');
        return;
      }

      if (message.type !== 'auth' || typeof message.token !== 'string') {
        ws.close(REALTIME_SESSION_REVOKED_CODE, 'auth_required');
        return;
      }

      void authenticateToken(message.token)
        .then((authenticated) => {
          if (!admitWithinCaps(authenticated, ip)) {
            ws.close(REALTIME_FORBIDDEN_CODE, 'connection_limit');
            return;
          }
          registerClient(ws, authenticated, message.token!, ip);
        })
        .catch(() => {
          ws.close(REALTIME_SESSION_REVOKED_CODE, 'auth_failed');
        });
    });

    ws.on('close', clearPending);
    ws.on('error', clearPending);
  });
}

function primaryOrganization(authenticated: AuthenticatedSocket): string | undefined {
  return authenticated.payload.orgId ?? authenticated.connection.organizationIds[0];
}

function admitWithinCaps(authenticated: AuthenticatedSocket, ip: string): boolean {
  const config = getEnvConfig();
  const orgId = primaryOrganization(authenticated);

  if ((counters.ip.get(ip) ?? 0) >= config.WS_MAX_CONNECTIONS_PER_IP) return false;
  if (
    (counters.user.get(authenticated.connection.userId) ?? 0) >=
    config.WS_MAX_CONNECTIONS_PER_USER
  ) {
    return false;
  }
  if (orgId && (counters.org.get(orgId) ?? 0) >= config.WS_MAX_CONNECTIONS_PER_ORG) {
    return false;
  }
  return true;
}

function incrementCounters(authenticated: AuthenticatedSocket, ip: string): void {
  const { connection } = authenticated;
  counters.ip.set(ip, (counters.ip.get(ip) ?? 0) + 1);
  counters.user.set(connection.userId, (counters.user.get(connection.userId) ?? 0) + 1);
  const orgId = primaryOrganization(authenticated);
  if (orgId) counters.org.set(orgId, (counters.org.get(orgId) ?? 0) + 1);
}

function decrementCounter(map: Map<string, number>, key: string | undefined): void {
  if (!key) return;
  const next = (map.get(key) ?? 0) - 1;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
}

function cleanupSession(clientId: string, entryOverride?: RealtimeSessionEntry): void {
  const entry = entryOverride ?? sessions.get(clientId);
  if (!entry) return;
  if (!sessions.delete(entry.clientId)) return;
  wsConnectionsActive.dec();
  getBroadcaster().removeClient(entry.clientId);
  decrementCounter(counters.ip, entry.ip);
  decrementCounter(counters.user, entry.userId);
  decrementCounter(counters.org, entry.organizationId);
}

function closeEntry(entry: RealtimeSessionEntry, code: number, reason: string): void {
  wsDisconnects.inc({ reason });
  cleanupSession(entry.clientId, entry);
  try {
    entry.ws.close(code, reason.slice(0, 120));
  } catch {
    try {
      entry.ws.terminate();
    } catch {
      /* ignore */
    }
  }
}

function closeAllRealtimeSessions(reason: string): number {
  const entries = [...sessions.values()];
  for (const entry of entries) {
    closeEntry(entry, REALTIME_SESSION_REVOKED_CODE, reason);
  }
  for (const entry of pending.values()) {
    clearTimeout(entry.timer);
    try {
      entry.ws.close(REALTIME_SESSION_REVOKED_CODE, reason);
    } catch {
      entry.ws.terminate();
    }
  }
  pending.clear();
  counters.ip.clear();
  counters.user.clear();
  counters.org.clear();
  return entries.length;
}

export function closeRealtimeSessions(
  filter: { userId?: string; familyId?: string },
  reason = 'session_revoked'
): number {
  if (!filter.userId && !filter.familyId) return 0;

  let closed = 0;
  for (const entry of [...sessions.values()]) {
    const matchesUser = filter.userId ? entry.userId === filter.userId : false;
    const matchesFamily = filter.familyId ? entry.sid === filter.familyId : false;
    if (!matchesUser && !matchesFamily) continue;
    closeEntry(entry, REALTIME_SESSION_REVOKED_CODE, reason);
    closed += 1;
  }
  return closed;
}

/** Apply a distributed security event to local connections. */
export async function applyRealtimeSecurityEvent(event: RealtimeSecurityEvent): Promise<void> {
  switch (event.type) {
    case 'session.revoked':
      if (event.sessionId) closeRealtimeSessions({ familyId: event.sessionId }, 'session_revoked');
      else closeRealtimeSessions({ userId: event.userId }, 'session_revoked');
      return;
    case 'user.sessions_revoked_all':
    case 'user.password_changed':
    case 'user.token_generation_changed':
      closeRealtimeSessions({ userId: event.userId }, event.type);
      return;
    case 'organization.membership_removed':
    case 'organization.membership_role_changed':
      await revalidateRealtimeSessions({ userId: event.userId });
      return;
    default:
      return;
  }
}

export async function revalidateRealtimeSessions(filter: { userId?: string } = {}): Promise<{
  checked: number;
  closed: number;
  membershipsUpdated: number;
}> {
  let checked = 0;
  let closed = 0;
  let membershipsUpdated = 0;
  const broadcaster = getBroadcaster();
  const now = Date.now();

  for (const entry of [...sessions.values()]) {
    if (filter.userId && entry.userId !== filter.userId) continue;
    checked += 1;
    try {
      const payload = await verifyAccessToken(entry.token);

      if (payload.sid !== entry.sid) {
        closeEntry(entry, REALTIME_SESSION_REVOKED_CODE, 'session_mismatch');
        closed += 1;
        continue;
      }

      const memberships = await OrgMembershipModel.find({ userId: entry.userId })
        .select('organizationId')
        .lean();
      const organizationIds = memberships.map((m) => m.organizationId.toString());

      if (organizationIds.length === 0) {
        closeEntry(entry, REALTIME_SESSION_REVOKED_CODE, 'no_membership');
        closed += 1;
        continue;
      }

      const changed =
        entry.connection.organizationIds.length !== organizationIds.length ||
        entry.connection.organizationIds.some((id) => !organizationIds.includes(id));
      if (changed) membershipsUpdated += 1;

      entry.connection.organizationIds = organizationIds;
      entry.lastRevalidatedAt = now;

      for (const orgId of broadcaster.getSubscriptions(entry.clientId)) {
        if (!organizationIds.includes(orgId)) {
          broadcaster.unsubscribe(entry.clientId, orgId);
        }
      }
    } catch {
      closeEntry(entry, REALTIME_SESSION_REVOKED_CODE, 'token_invalid');
      closed += 1;
    }
  }

  return { checked, closed, membershipsUpdated };
}

export function getRealtimeSessionCount(): number {
  return sessions.size;
}

export function getRealtimePendingCount(): number {
  return pending.size;
}

export function getRealtimeConnectionCounters(): { ip: number; user: number; org: number } {
  const total = (map: Map<string, number>) =>
    [...map.values()].reduce((sum, value) => sum + value, 0);
  return { ip: total(counters.ip), user: total(counters.user), org: total(counters.org) };
}

export function __resetRealtimeForTests(): void {
  closeAllRealtimeSessions('test_reset');
}

function registerClient(
  ws: WebSocket,
  authenticated: AuthenticatedSocket,
  token: string,
  ip: string
): void {
  const config = getEnvConfig();
  const { connection, payload } = authenticated;
  const clientId = randomUUID();
  const organizationId = primaryOrganization(authenticated);

  const entry: RealtimeSessionEntry = {
    clientId,
    ws,
    token,
    userId: connection.userId,
    ...(payload.sid ? { sid: payload.sid } : {}),
    ...(organizationId ? { organizationId } : {}),
    ip,
    connection,
    lastActivityAt: Date.now(),
    lastRevalidatedAt: Date.now(),
    rateWindowStart: Date.now(),
    rateCount: 0,
  };

  incrementCounters(authenticated, ip);

  getBroadcaster().addClient({
    id: clientId,
    connection,
    subscribed: new Set(),
    send: (message) => {
      if (ws.readyState !== 1) return;
      if (ws.bufferedAmount > config.WS_MAX_BUFFERED_BYTES) {
        logger.warn({ clientId }, 'Closing slow websocket consumer (backpressure)');
        closeEntry(entry, REALTIME_BACKPRESSURE_CODE, 'backpressure');
        return;
      }
      ws.send(JSON.stringify(message));
    },
  });

  sessions.set(clientId, entry);
  wsConnectionsActive.inc();

  ws.on('pong', () => {
    (ws as WebSocket & { isAlive?: boolean }).isAlive = true;
    entry.lastActivityAt = Date.now();
  });
  (ws as WebSocket & { isAlive?: boolean }).isAlive = true;

  ws.send(JSON.stringify({ type: 'ready', organizationIds: connection.organizationIds }));

  ws.on('message', (raw) => {
    const now = Date.now();
    if (now - entry.rateWindowStart > config.WS_MESSAGE_RATE_WINDOW_MS) {
      entry.rateWindowStart = now;
      entry.rateCount = 0;
    }
    entry.rateCount += 1;
    entry.lastActivityAt = now;

    if (entry.rateCount > config.WS_MESSAGE_RATE_LIMIT) {
      logger.warn({ clientId }, 'Websocket message rate exceeded');
      closeEntry(entry, REALTIME_POLICY_VIOLATION_CODE, 'rate_limited');
      return;
    }

    void handleMessage(raw.toString(), ws, clientId, connection, getBroadcaster());
  });

  ws.on('close', () => {
    if (sessions.has(clientId)) wsDisconnects.inc({ reason: 'client_closed' });
    cleanupSession(clientId, entry);
  });
  ws.on('error', () => cleanupSession(clientId, entry));

  logger.debug({ clientId, userId: connection.userId }, 'Realtime client connected');
}

async function handleMessage(
  raw: string,
  ws: WebSocket,
  clientId: string,
  connection: AuthenticatedConnection,
  broadcaster: RealtimeBroadcaster
): Promise<void> {
  const send = (message: unknown) => {
    if (ws.readyState === 1) ws.send(JSON.stringify(message));
  };

  let message: WsClientMessage;
  try {
    message = JSON.parse(raw) as WsClientMessage;
  } catch {
    send({ type: 'error', code: 'BAD_MESSAGE', message: 'Malformed JSON' });
    return;
  }

  switch (message.type) {
    case 'auth':
      wsMessages.inc({ type: 'auth' });
      break;
    case 'ping':
      wsMessages.inc({ type: 'ping' });
      send({ type: 'pong' });
      return;

    case 'subscribe': {
      wsMessages.inc({ type: 'subscribe' });
      if (typeof message.organizationId !== 'string' || message.organizationId.length === 0) {
        send({ type: 'error', code: 'BAD_MESSAGE', message: 'organizationId is required' });
        return;
      }

      if (!connection.organizationIds.includes(message.organizationId)) {
        send({ type: 'error', code: 'FORBIDDEN', message: 'Not a member of this organization' });
        return;
      }

      const ok = broadcaster.subscribe(clientId, message.organizationId);
      if (!ok) {
        send({ type: 'error', code: 'FORBIDDEN', message: 'Not a member of this organization' });
        return;
      }

      if (typeof message.after === 'number' && message.after >= 0) {
        try {
          const missed = await listEventsAfter(message.organizationId, message.after, 100);
          for (const evt of missed) {
            send({
              type: 'event',
              event: {
                id: evt.eventId,
                type: evt.type,
                organizationId: evt.organizationId,
                sequence: evt.sequence,
                timestamp: evt.createdAt.toISOString(),
                ...(evt.taskId ? { taskId: evt.taskId } : {}),
                ...(evt.sessionId ? { sessionId: evt.sessionId } : {}),
                ...(evt.employeeId ? { employeeId: evt.employeeId } : {}),
                ...(evt.payload ? { data: evt.payload } : {}),
              },
            });
          }
        } catch (error) {
          logger.warn({ err: error }, 'Event replay failed');
        }
      }

      send({ type: 'subscribed', organizationId: message.organizationId });
      return;
    }

    case 'unsubscribe':
      wsMessages.inc({ type: 'unsubscribe' });
      broadcaster.unsubscribe(clientId, message.organizationId);
      send({ type: 'unsubscribed', organizationId: message.organizationId });
      return;

    default:
      send({ type: 'error', code: 'BAD_MESSAGE', message: 'Unknown message' });
  }
}
