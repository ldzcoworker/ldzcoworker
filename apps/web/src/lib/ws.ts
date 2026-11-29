// =============================================================================
// Realtime Client — Authenticated WebSocket with Reconnect
// =============================================================================

import type { WsClientMessage, WsServerMessage, RealtimeEvent } from '@ai-coworker/shared';

export interface RealtimeClientOptions {
  /** Absolute or relative ws URL. Defaults to same-origin /ws. */
  url?: string;
  getToken: () => string | null;
  onEvent: (event: RealtimeEvent) => void;
  onStatusChange?: (status: 'connecting' | 'open' | 'closed') => void;
  /** Injected for tests. */
  WebSocketImpl?: typeof WebSocket;
  /** Base reconnect delay; doubled per attempt up to maxReconnectDelayMs. */
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  maxReconnectAttempts?: number;
  schedule?: (fn: () => void, ms: number) => unknown;
  clearScheduled?: (handle: unknown) => void;
}

/**
 * WebSocket client that:
 *  - authenticates with the access token in the query string,
 *  - resubscribes to the active organization after every reconnect,
 *  - never causes server-side side effects (subscribe only),
 *  - deduplicates events by id.
 */
export class RealtimeClient {
  private ws: WebSocket | null = null;
  private readonly opts: Required<
    Pick<
      RealtimeClientOptions,
      'getToken' | 'onEvent' | 'reconnectDelayMs' | 'maxReconnectDelayMs' | 'maxReconnectAttempts'
    >
  > &
    RealtimeClientOptions;
  private organizationId: string | null = null;
  private attempt = 0;
  private closedByUser = false;
  private reconnectHandle: unknown = null;
  private seen = new Set<string>();
  private subscriptions = new Set<string>();
  /** Highest durable sequence received; sent as the replay cursor on reconnect. */
  private lastSequence = 0;
  private connectedBefore = false;

  constructor(options: RealtimeClientOptions) {
    this.opts = {
      reconnectDelayMs: 1_000,
      maxReconnectDelayMs: 30_000,
      maxReconnectAttempts: 10,
      ...options,
    };
  }

  get isOpen(): boolean {
    return this.ws?.readyState === 1;
  }

  get reconnectAttempts(): number {
    return this.attempt;
  }

  /** Start the connection and subscribe to one organization. */
  connect(organizationId: string): void {
    this.organizationId = organizationId;
    this.closedByUser = false;
    this.open();
  }

  /** Switch the active organization without dropping the socket. */
  switchOrganization(organizationId: string): void {
    const previous = this.organizationId;
    this.organizationId = organizationId;

    if (this.isOpen) {
      if (previous) this.send({ type: 'unsubscribe', organizationId: previous });
      this.send({ type: 'subscribe', organizationId });
    }
  }

  disconnect(): void {
    this.closedByUser = true;
    this.cancelReconnect();

    const socket = this.ws;
    this.ws = null;

    if (socket) {
      // onclose emits the single 'closed' transition.
      socket.close();
    } else {
      this.opts.onStatusChange?.('closed');
    }
  }

  /** Mark an event id as already processed (dedupe across reconnects). */
  hasSeen(id: string): boolean {
    return this.seen.has(id);
  }

  private resolveUrl(): string {
    const configured = this.opts.url;
    if (configured) return configured;

    const location = (globalThis as { location?: { protocol: string; host: string } }).location;
    if (location) {
      const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${scheme}//${location.host}/ws`;
    }
    return 'ws://localhost:3000/ws';
  }

  private open(): void {
    const Impl = this.opts.WebSocketImpl ?? (typeof WebSocket !== 'undefined' ? WebSocket : undefined);
    if (!Impl) return;

    this.opts.onStatusChange?.('connecting');

    let socket: WebSocket;
    try {
      socket = new Impl(this.resolveUrl());
    } catch {
      this.scheduleReconnect();
      return;
    }

    this.ws = socket;

    socket.onopen = () => {
      this.attempt = 0;
      this.opts.onStatusChange?.('connecting');

      // P29-1b: never put the access token in the URL. Authenticate with the
      // first frame; the server replies 'ready' once authenticated.
      const token = this.opts.getToken();
      if (!token) {
        this.disconnect();
        return;
      }
      this.send({ type: 'auth', token });
    };

    socket.onmessage = (raw: MessageEvent) => {
      let message: WsServerMessage;
      try {
        message = JSON.parse(String(raw.data)) as WsServerMessage;
      } catch {
        return;
      }

      if (message.type === 'ready') {
        this.opts.onStatusChange?.('open');
        if (this.organizationId) {
          // On reconnection, replay durable events after the last sequence.
          this.send({
            type: 'subscribe',
            organizationId: this.organizationId,
            ...(this.connectedBefore && this.lastSequence > 0
              ? { after: this.lastSequence }
              : {}),
          });
          this.connectedBefore = true;
        }
        return;
      }

      if (message.type === 'event') {
        const event = message.event;
        if (this.seen.has(event.id)) return; // duplicate delivery
        this.seen.add(event.id);
        if (typeof event.sequence === 'number' && event.sequence > this.lastSequence) {
          this.lastSequence = event.sequence;
        }
        if (this.seen.size > 2_000) {
          // Bound memory; keep the most recent half.
          const ids = [...this.seen];
          this.seen = new Set(ids.slice(ids.length - 1_000));
        }
        this.opts.onEvent(event);
        return;
      }

      if (message.type === 'subscribed') {
        this.subscriptions.add(message.organizationId);
      }
    };

    socket.onclose = (event: CloseEvent) => {
      this.ws = null;
      this.opts.onStatusChange?.('closed');

      // 4001 = session revoked (or auth failed/timeout): do not loop.
      if (event?.code === 4001) {
        this.closedByUser = true;
        return;
      }
      if (!this.closedByUser) this.scheduleReconnect();
    };

    socket.onerror = () => {
      // onclose follows; reconnect is scheduled there.
    };
  }

  private send(message: WsClientMessage): void {
    if (this.ws?.readyState === 1) {
      this.ws.send(JSON.stringify(message));
    }
  }

  private scheduleReconnect(): void {
    if (this.closedByUser) return;
    if (this.attempt >= this.opts.maxReconnectAttempts) return;

    this.attempt += 1;
    const delay = Math.min(
      this.opts.reconnectDelayMs * Math.pow(2, this.attempt - 1),
      this.opts.maxReconnectDelayMs
    );

    const schedule =
      this.opts.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    const clear = this.opts.clearScheduled ?? ((h: unknown) => clearTimeout(h as never));

    this.cancelReconnect();
    this.reconnectHandle = schedule(() => {
      this.reconnectHandle = null;
      this.open();
    }, delay);

    void clear; // retained for symmetry with injected schedulers
  }

  private cancelReconnect(): void {
    if (this.reconnectHandle !== null) {
      const clear = this.opts.clearScheduled ?? ((h: unknown) => clearTimeout(h as never));
      clear(this.reconnectHandle);
      this.reconnectHandle = null;
    }
  }
}
