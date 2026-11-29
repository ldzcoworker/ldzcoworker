// =============================================================================
// useRealtime — Organization-Scoped Live Events
// =============================================================================

import { useEffect, useMemo, useRef, useState } from 'react';
import type { RealtimeEvent } from '@ai-coworker/shared';
import { RealtimeClient } from '../lib/ws';
import { EventStore } from '../lib/events';
import { useAuth } from '../auth/AuthContext';

export type RealtimeStatus = 'connecting' | 'open' | 'closed';

export interface UseRealtimeResult {
  events: RealtimeEvent[];
  status: RealtimeStatus;
  /** Called by consumers that want to react to each event exactly once. */
  subscribe: (listener: (event: RealtimeEvent) => void) => () => void;
}

/**
 * Maintains one WebSocket connection per authenticated session and follows the
 * active organization. Reconnects automatically; events are deduplicated.
 */
export function useRealtime(): UseRealtimeResult {
  const { accessToken, currentOrganization } = useAuth();
  const organizationId = currentOrganization?.id ?? null;

  const storeRef = useRef(new EventStore(300));
  const listenersRef = useRef(new Set<(event: RealtimeEvent) => void>());
  const clientRef = useRef<RealtimeClient | null>(null);
  const tokenRef = useRef(accessToken);
  tokenRef.current = accessToken;

  const [status, setStatus] = useState<RealtimeStatus>('closed');
  const [version, setVersion] = useState(0);

  // Create the client once per session.
  useEffect(() => {
    if (!accessToken) {
      clientRef.current?.disconnect();
      clientRef.current = null;
      setStatus('closed');
      return;
    }

    const client = new RealtimeClient({
      getToken: () => tokenRef.current,
      onEvent: (event) => {
        if (!storeRef.current.add(event)) return;
        for (const listener of listenersRef.current) {
          try {
            listener(event);
          } catch {
            /* a listener must not break others */
          }
        }
        setVersion((v) => v + 1);
      },
      onStatusChange: (next) => setStatus(next),
    });

    clientRef.current = client;
    return () => {
      client.disconnect();
      clientRef.current = null;
    };
  }, [accessToken]);

  // Follow the active organization.
  useEffect(() => {
    const client = clientRef.current;
    if (!client || !organizationId) return;
    client.connect(organizationId);
    return () => client.disconnect();
  }, [organizationId, accessToken]);

  const subscribe = useMemo(
    () => (listener: (event: RealtimeEvent) => void) => {
      listenersRef.current.add(listener);
      return () => listenersRef.current.delete(listener);
    },
    []
  );

  const events = useMemo(() => storeRef.current.list(), [version]);

  return { events, status, subscribe };
}
