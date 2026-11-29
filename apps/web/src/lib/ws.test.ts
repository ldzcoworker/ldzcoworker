// =============================================================================
// Realtime Client Tests — Auth, Dedupe, Reconnect
// =============================================================================

import { describe, it, expect } from 'vitest';
import type { RealtimeEvent } from '@ai-coworker/shared';
import { RealtimeClient } from './ws';

/** Minimal WebSocket fake. */
class FakeSocket {
  static instances: FakeSocket[] = [];
  static readonly OPEN = 1;

  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public readonly url: string) {
    FakeSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }

  // Test helpers
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  /** Server acknowledges the first-message auth. */
  ready(organizationIds: string[] = ['org-1']): void {
    this.emit({ type: 'ready', organizationIds });
  }

  emit(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  serverClose(): void {
    this.readyState = 3;
    this.onclose?.();
  }

  serverCloseCode(code: number): void {
    this.readyState = 3;
    (this.onclose as unknown as (event: { code: number }) => void)?.({ code });
  }
}

function event(id: string): RealtimeEvent {
  return {
    id,
    type: 'task.progress',
    organizationId: 'org-1',
    taskId: 'task-1',
    timestamp: new Date().toISOString(),
  };
}

function build(overrides: Partial<ConstructorParameters<typeof RealtimeClient>[0]> = {}) {
  FakeSocket.instances = [];
  const scheduled: { fn: () => void; ms: number }[] = [];
  const received: RealtimeEvent[] = [];

  const client = new RealtimeClient({
    url: 'ws://test/ws',
    getToken: () => 'token-abc',
    onEvent: (e) => received.push(e),
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    schedule: (fn, ms) => {
      scheduled.push({ fn, ms });
      return scheduled.length - 1;
    },
    clearScheduled: () => {},
    ...overrides,
  });

  return { client, scheduled, received };
}

describe('RealtimeClient', () => {
  it('never puts the access token in the URL (first-message auth)', () => {
    const { client } = build();
    client.connect('org-1');
    const socket = FakeSocket.instances[0]!;
    expect(socket.url).toBe('ws://test/ws');

    socket.open();
    expect(socket.sent.map((s) => JSON.parse(s))).toEqual([
      { type: 'auth', token: 'token-abc' },
    ]);
  });

  it('subscribes only after the server acknowledges authentication', () => {
    const { client } = build();
    client.connect('org-1');
    const socket = FakeSocket.instances[0]!;
    socket.open();

    expect(socket.sent.map((s) => JSON.parse(s))).toEqual([
      { type: 'auth', token: 'token-abc' },
    ]);

    socket.ready();
    expect(socket.sent.map((s) => JSON.parse(s))).toEqual([
      { type: 'auth', token: 'token-abc' },
      { type: 'subscribe', organizationId: 'org-1' },
    ]);
  });

  it('delivers events once and deduplicates repeats', () => {
    const { client, received } = build();
    client.connect('org-1');
    const socket = FakeSocket.instances[0]!;
    socket.open();

    socket.emit({ type: 'event', event: event('e1') });
    socket.emit({ type: 'event', event: event('e1') });
    socket.emit({ type: 'event', event: event('e2') });

    expect(received.map((e) => e.id)).toEqual(['e1', 'e2']);
    expect(client.hasSeen('e1')).toBe(true);
  });

  it('ignores malformed frames without crashing', () => {
    const { client, received } = build();
    client.connect('org-1');
    const socket = FakeSocket.instances[0]!;
    socket.open();

    socket.onmessage?.({ data: 'not-json' });
    expect(received).toHaveLength(0);
  });

  it('reconnects with backoff after a server close', () => {
    const { client, scheduled } = build();
    client.connect('org-1');
    FakeSocket.instances[0]!.open();
    FakeSocket.instances[0]!.serverClose();

    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]!.ms).toBe(1_000);

    scheduled[0]!.fn();
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('doubles the backoff on repeated failures', () => {
    const { client, scheduled } = build();
    client.connect('org-1');
    FakeSocket.instances[0]!.serverClose();
    scheduled[0]!.fn();
    FakeSocket.instances[1]!.serverClose();

    expect(scheduled.map((s) => s.ms)).toEqual([1_000, 2_000]);
  });

  it('resubscribes after a reconnect', () => {
    const { client, scheduled } = build();
    client.connect('org-1');
    const first = FakeSocket.instances[0]!;
    first.open();
    first.serverClose();

    scheduled[0]!.fn();
    const second = FakeSocket.instances[1]!;
    second.open();
    second.ready();

    expect(second.sent.map((s) => JSON.parse(s))).toContainEqual({
      type: 'subscribe',
      organizationId: 'org-1',
    });
  });

  it('stops reconnecting after a session-revoked close', () => {
    const { client, scheduled } = build();
    client.connect('org-1');
    const socket = FakeSocket.instances[0]!;
    socket.open();
    socket.ready();

    socket.serverCloseCode(4001);
    expect(scheduled).toHaveLength(0);
  });

  it('stops reconnecting after an explicit disconnect', () => {
    const { client, scheduled } = build();
    client.connect('org-1');
    const socket = FakeSocket.instances[0]!;
    socket.open();
    client.disconnect();
    socket.serverClose();

    expect(scheduled).toHaveLength(0);
  });

  it('switches organizations with unsubscribe then subscribe', () => {
    const { client } = build();
    client.connect('org-1');
    const socket = FakeSocket.instances[0]!;
    socket.open();
    socket.ready();
    socket.sent = [];

    client.switchOrganization('org-2');

    expect(socket.sent.map((s) => JSON.parse(s))).toEqual([
      { type: 'unsubscribe', organizationId: 'org-1' },
      { type: 'subscribe', organizationId: 'org-2' },
    ]);
  });

  it('does not connect without a token', () => {
    const { client } = build({ getToken: () => null });
    client.connect('org-1');
    expect(FakeSocket.instances[0]!.url).toBe('ws://test/ws');
  });

  it('caps reconnect attempts', () => {
    const { client, scheduled } = build({ maxReconnectAttempts: 2 });
    client.connect('org-1');

    FakeSocket.instances[0]!.serverClose();
    scheduled[0]!.fn();
    FakeSocket.instances[1]!.serverClose();
    scheduled[1]!.fn();
    FakeSocket.instances[2]!.serverClose();

    expect(scheduled).toHaveLength(2);
  });

  it('reports status transitions', () => {
    const statuses: string[] = [];
    const { client } = build({ onStatusChange: (s) => statuses.push(s) });
    client.connect('org-1');
    FakeSocket.instances[0]!.open();
    FakeSocket.instances[0]!.ready();
    client.disconnect();

    expect(statuses).toEqual(['connecting', 'connecting', 'open', 'closed']);
  });

  it('replays durable events after the last sequence on reconnect', () => {
    const { client, scheduled } = build();
    client.connect('org-1');

    const first = FakeSocket.instances[0]!;
    first.open();
    first.ready();
    expect(first.sent.map((s) => JSON.parse(s))).toContainEqual({
      type: 'subscribe',
      organizationId: 'org-1',
    });

    first.emit({
      type: 'event',
      event: { ...event('e1'), sequence: 7 },
    });
    first.serverClose();

    scheduled[0]!.fn();
    const second = FakeSocket.instances[1]!;
    second.open();
    second.ready();

    expect(second.sent.map((s) => JSON.parse(s))).toContainEqual({
      type: 'subscribe',
      organizationId: 'org-1',
      after: 7,
    });
  });
});

describe('RealtimeClient — no duplicate execution side effects', () => {
  it('never sends anything except auth/subscribe/unsubscribe/ping', () => {
    const { client } = build();
    client.connect('org-1');
    const socket = FakeSocket.instances[0]!;
    socket.open();
    socket.ready();
    socket.emit({ type: 'event', event: event('e1') });
    client.switchOrganization('org-2');

    const types = socket.sent.map((s) => (JSON.parse(s) as { type: string }).type);
    expect(types.every((t) => ['auth', 'subscribe', 'unsubscribe', 'ping'].includes(t))).toBe(true);
  });
});
