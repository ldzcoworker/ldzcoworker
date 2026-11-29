// =============================================================================
// Realtime Broadcaster — Room Management (Pure)
// =============================================================================
// Rooms are keyed by organizationId. A client only joins rooms its
// authenticated memberships allow.

import type { RealtimeEvent, WsServerMessage } from '@ai-coworker/shared';
import { canReceiveEvent, canSubscribe, sanitizeEvent } from './authorization.js';
import type { AuthenticatedConnection } from './authorization.js';

export interface RealtimeClient {
  id: string;
  connection: AuthenticatedConnection;
  /** Organization rooms this client currently receives. */
  subscribed: Set<string>;
  /** Transport send. Errors are swallowed so one bad socket cannot break others. */
  send: (message: WsServerMessage) => void;
}

export interface BroadcastResult {
  delivered: number;
  skippedUnsafe: number;
}

/**
 * In-memory room registry. One instance per API process.
 */
export class RealtimeBroadcaster {
  private readonly clients = new Map<string, RealtimeClient>();
  private readonly rooms = new Map<string, Set<string>>();

  addClient(client: RealtimeClient): void {
    this.clients.set(client.id, client);
  }

  removeClient(clientId: string): void {
    const client = this.clients.get(clientId);
    if (!client) return;

    for (const orgId of client.subscribed) {
      this.rooms.get(orgId)?.delete(clientId);
      if (this.rooms.get(orgId)?.size === 0) this.rooms.delete(orgId);
    }
    this.clients.delete(clientId);
  }

  /**
   * Subscribe a client to an organization room.
   * Returns false when the user is not a member of that organization.
   */
  subscribe(clientId: string, organizationId: string): boolean {
    const client = this.clients.get(clientId);
    if (!client) return false;

    if (!canSubscribe(client.connection, organizationId)) return false;

    client.subscribed.add(organizationId);
    const room = this.rooms.get(organizationId) ?? new Set<string>();
    room.add(clientId);
    this.rooms.set(organizationId, room);
    return true;
  }

  unsubscribe(clientId: string, organizationId: string): boolean {
    const client = this.clients.get(clientId);
    if (!client) return false;

    client.subscribed.delete(organizationId);
    const room = this.rooms.get(organizationId);
    if (room) {
      room.delete(clientId);
      if (room.size === 0) this.rooms.delete(organizationId);
    }
    return true;
  }

  /**
   * Deliver an event to every subscriber of its organization.
   * Unsafe payloads are dropped rather than forwarded.
   */
  broadcast(event: RealtimeEvent): BroadcastResult {
    const room = this.rooms.get(event.organizationId);
    if (!room || room.size === 0) return { delivered: 0, skippedUnsafe: 0 };

    const safe = sanitizeEvent(event);
    if (!safe) return { delivered: 0, skippedUnsafe: 1 };

    let delivered = 0;
    for (const clientId of room) {
      const client = this.clients.get(clientId);
      if (!client) continue;
      if (!canReceiveEvent([...client.subscribed], safe)) continue;

      try {
        client.send({ type: 'event', event: safe });
        delivered += 1;
      } catch {
        // Drop broken sockets; they will reconnect and resubscribe.
      }
    }

    return { delivered, skippedUnsafe: 0 };
  }

  getClientCount(): number {
    return this.clients.size;
  }

  getRoomSize(organizationId: string): number {
    return this.rooms.get(organizationId)?.size ?? 0;
  }

  getSubscriptions(clientId: string): string[] {
    return [...(this.clients.get(clientId)?.subscribed ?? [])];
  }
}
