// =============================================================================
// Realtime Authorization & Broadcaster Tests
// =============================================================================

import { describe, it, expect } from 'vitest';
import type { RealtimeEvent, WsServerMessage } from '@ai-coworker/shared';
import {
  authenticateConnection,
  canSubscribe,
  canReceiveEvent,
  sanitizeEvent,
  RealtimeAuthError,
} from './authorization.js';
import { RealtimeBroadcaster, type RealtimeClient } from './broadcaster.js';

const ORG_A = 'org-a';
const ORG_B = 'org-b';

function event(overrides: Partial<RealtimeEvent> = {}): RealtimeEvent {
  return {
    id: 'evt-1',
    type: 'task.completed',
    organizationId: ORG_A,
    taskId: 'task-1',
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

function makeClient(id: string, organizationIds: string[]): RealtimeClient & { sent: WsServerMessage[] } {
  const sent: WsServerMessage[] = [];
  return {
    id,
    connection: { userId: `user-${id}`, email: `${id}@example.com`, organizationIds },
    subscribed: new Set<string>(),
    sent,
    send: (message) => sent.push(message),
  };
}

describe('authenticateConnection', () => {
  const verify = async (token: string) => {
    if (token === 'good') return { userId: 'u1', email: 'u1@example.com' };
    throw new Error('bad token');
  };
  const memberships = async (userId: string) => (userId === 'u1' ? [ORG_A] : []);

  it('rejects a missing token', async () => {
    await expect(authenticateConnection(undefined, verify, memberships)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it('rejects an empty token', async () => {
    await expect(authenticateConnection('   ', verify, memberships)).rejects.toBeInstanceOf(
      RealtimeAuthError
    );
  });

  it('rejects an invalid token', async () => {
    await expect(authenticateConnection('bad', verify, memberships)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it('rejects a user with no memberships', async () => {
    await expect(
      authenticateConnection('good', async () => ({ userId: 'u2', email: 'x@y.z' }), memberships)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('returns memberships derived from the database', async () => {
    const connection = await authenticateConnection('good', verify, memberships);
    expect(connection.userId).toBe('u1');
    expect(connection.organizationIds).toEqual([ORG_A]);
  });
});

describe('subscription authorization', () => {
  const connection = { userId: 'u1', email: 'u1@example.com', organizationIds: [ORG_A] };

  it('allows a member organization', () => {
    expect(canSubscribe(connection, ORG_A)).toBe(true);
  });

  it('denies another organization', () => {
    expect(canSubscribe(connection, ORG_B)).toBe(false);
  });

  it('denies receiving events for a foreign organization', () => {
    expect(canReceiveEvent([ORG_A], event({ organizationId: ORG_B }))).toBe(false);
  });
});

describe('sanitizeEvent', () => {
  it('strips unsafe payloads containing credentials', () => {
    expect(
      sanitizeEvent(event({ data: { apiKey: 'sk-abcdef123456' } }))
    ).toBeNull();
    expect(sanitizeEvent(event({ data: { header: 'Bearer abcdef' } }))).toBeNull();
    expect(sanitizeEvent(event({ data: { password: 'hunter2' } }))).toBeNull();
  });

  it('keeps safe payloads intact', () => {
    const safe = sanitizeEvent(event({ data: { step: 3, tool: 'datetime.now' } }));
    expect(safe?.data).toEqual({ step: 3, tool: 'datetime.now' });
    expect(safe?.id).toBe('evt-1');
  });

  it('drops undefined optional fields', () => {
    const safe = sanitizeEvent({ ...event(), taskId: undefined, sessionId: undefined });
    expect(safe && 'taskId' in safe).toBe(false);
  });
});

describe('RealtimeBroadcaster', () => {
  it('delivers events only to subscribers of that organization', () => {
    const broadcaster = new RealtimeBroadcaster();
    const a = makeClient('a', [ORG_A]);
    const b = makeClient('b', [ORG_B]);
    broadcaster.addClient(a);
    broadcaster.addClient(b);

    expect(broadcaster.subscribe('a', ORG_A)).toBe(true);
    expect(broadcaster.subscribe('b', ORG_A)).toBe(false); // not a member
    expect(broadcaster.subscribe('b', ORG_B)).toBe(true);

    const result = broadcaster.broadcast(event());
    expect(result.delivered).toBe(1);
    expect(a.sent).toHaveLength(1);
    expect(b.sent).toHaveLength(0);
  });

  it('never delivers an event for another organization even if subscribed elsewhere', () => {
    const broadcaster = new RealtimeBroadcaster();
    const a = makeClient('a', [ORG_A]);
    broadcaster.addClient(a);
    broadcaster.subscribe('a', ORG_A);

    broadcaster.broadcast(event({ organizationId: ORG_B }));
    expect(a.sent).toHaveLength(0);
  });

  it('drops unsafe events instead of forwarding them', () => {
    const broadcaster = new RealtimeBroadcaster();
    const a = makeClient('a', [ORG_A]);
    broadcaster.addClient(a);
    broadcaster.subscribe('a', ORG_A);

    const result = broadcaster.broadcast(event({ data: { apiKey: 'sk-secret-value' } }));
    expect(result.skippedUnsafe).toBe(1);
    expect(a.sent).toHaveLength(0);
  });

  it('unsubscribes and cleans up empty rooms', () => {
    const broadcaster = new RealtimeBroadcaster();
    const a = makeClient('a', [ORG_A]);
    broadcaster.addClient(a);
    broadcaster.subscribe('a', ORG_A);
    expect(broadcaster.getRoomSize(ORG_A)).toBe(1);

    broadcaster.unsubscribe('a', ORG_A);
    expect(broadcaster.getRoomSize(ORG_A)).toBe(0);
    expect(broadcaster.broadcast(event()).delivered).toBe(0);
  });

  it('removes a client from every room on disconnect', () => {
    const broadcaster = new RealtimeBroadcaster();
    const a = makeClient('a', [ORG_A, ORG_B]);
    broadcaster.addClient(a);
    broadcaster.subscribe('a', ORG_A);
    broadcaster.subscribe('a', ORG_B);

    broadcaster.removeClient('a');
    expect(broadcaster.getClientCount()).toBe(0);
    expect(broadcaster.getRoomSize(ORG_A)).toBe(0);
    expect(broadcaster.getRoomSize(ORG_B)).toBe(0);
  });

  it('survives a failing send without dropping other clients', () => {
    const broadcaster = new RealtimeBroadcaster();
    const good = makeClient('good', [ORG_A]);
    const bad = makeClient('bad', [ORG_A]);
    bad.send = () => {
      throw new Error('socket dead');
    };

    broadcaster.addClient(good);
    broadcaster.addClient(bad);
    broadcaster.subscribe('good', ORG_A);
    broadcaster.subscribe('bad', ORG_A);

    const result = broadcaster.broadcast(event());
    expect(result.delivered).toBe(1);
    expect(good.sent).toHaveLength(1);
  });

  it('ignores subscribe requests from unknown clients', () => {
    const broadcaster = new RealtimeBroadcaster();
    expect(broadcaster.subscribe('ghost', ORG_A)).toBe(false);
  });
});
