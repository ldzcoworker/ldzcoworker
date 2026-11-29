// =============================================================================
// Realtime Authorization — Pure, Testable
// =============================================================================
// A connection is only ever allowed to receive events for organizations the
// authenticated user is a member of. Nothing the client sends is trusted.

import type { RealtimeEvent } from '@ai-coworker/shared';

export interface AuthenticatedConnection {
  userId: string;
  email: string;
  /** Organizations this connection may observe. Never client-provided. */
  organizationIds: string[];
}

export type TokenVerifier = (token: string) => Promise<{ userId: string; email: string }>;
export type MembershipLookup = (userId: string) => Promise<string[]>;

export class RealtimeAuthError extends Error {
  constructor(message: string, public readonly code: string) {
    super(message);
    this.name = 'RealtimeAuthError';
  }
}

/**
 * Authenticate a WebSocket connection.
 * The token is verified with the same JWT secrets as the REST API, then
 * memberships are loaded from the database.
 */
export async function authenticateConnection(
  token: string | undefined,
  verifyToken: TokenVerifier,
  lookupMemberships: MembershipLookup
): Promise<AuthenticatedConnection> {
  if (!token || token.trim().length === 0) {
    throw new RealtimeAuthError('Authentication token is required', 'UNAUTHORIZED');
  }

  let identity: { userId: string; email: string };
  try {
    identity = await verifyToken(token);
  } catch {
    throw new RealtimeAuthError('Invalid or expired token', 'UNAUTHORIZED');
  }

  const organizationIds = await lookupMemberships(identity.userId);
  if (organizationIds.length === 0) {
    throw new RealtimeAuthError('User has no organization membership', 'FORBIDDEN');
  }

  return {
    userId: identity.userId,
    email: identity.email,
    organizationIds,
  };
}

/** True when the connection may observe the requested organization. */
export function canSubscribe(connection: AuthenticatedConnection, organizationId: string): boolean {
  return connection.organizationIds.includes(organizationId);
}

/**
 * Decide whether an event should reach a subscriber.
 * Defence in depth: even if a room is misconfigured, an event for another
 * organization is dropped.
 */
export function canReceiveEvent(
  organizationIds: readonly string[],
  event: RealtimeEvent
): boolean {
  return organizationIds.includes(event.organizationId);
}

/**
 * Strip fields that must never leave the server, then verify the payload
 * contains no obvious secrets. Returns null when the event is unsafe.
 */
export function sanitizeEvent(event: RealtimeEvent): RealtimeEvent | null {
  const serialized = JSON.stringify(event.data ?? {});
  if (/api[-_]?key|bearer\s|sk-[a-z0-9]{8,}|secret|password/i.test(serialized)) {
    return null;
  }

  return {
    id: event.id,
    type: event.type,
    organizationId: event.organizationId,
    ...(event.taskId ? { taskId: event.taskId } : {}),
    ...(event.sessionId ? { sessionId: event.sessionId } : {}),
    ...(event.employeeId ? { employeeId: event.employeeId } : {}),
    timestamp: event.timestamp,
    ...(event.data ? { data: event.data } : {}),
  };
}
