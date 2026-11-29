// =============================================================================
// In-Memory Access Token Store (P29-1a)
// =============================================================================
// The access token lives only in module memory. It is never written to
// localStorage, sessionStorage, cookies or IndexedDB.

type Listener = (token: string | null) => void;

let token: string | null = null;
const listeners = new Set<Listener>();

export const tokenStore = {
  get(): string | null {
    return token;
  },

  set(next: string | null): void {
    token = next;
    for (const listener of listeners) {
      try {
        listener(token);
      } catch {
        /* listener failures must never break auth */
      }
    }
  },

  clear(): void {
    tokenStore.set(null);
  },

  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};
