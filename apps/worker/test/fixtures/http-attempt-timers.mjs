import { createHook } from 'node:async_hooks';
import { setImmediate as nextTurn } from 'node:timers/promises';

// Only a direct setTimeout call in the compiled fetchWithRetry method owns a deadline.
// Backoff's Promise executor and fetch internals each have a different immediate caller.
export function trackAttemptTimers() {
  const ids = [],
    live = new Map(),
    backoffs = [];
  const hook = createHook({
    init(id, type, trigger, resource) {
      if (type !== 'Timeout') return;
      const stack = new Error().stack.split('\n');
      const i = stack.findIndex((frame) => /at setTimeout \(node:timers:/.test(frame));
      if (i < 0) return;
      const caller = stack[i + 1] ?? '';
      if (/Adapter\.fetchWithRetry .*base-http\.adapter\.js:/.test(caller)) {
        ids.push(id);
        live.set(id, new WeakRef(resource));
      } else if (caller.includes('base-http.adapter.js') && stack[i + 2]?.includes('new Promise')) {
        backoffs.push(id);
      }
    },
    destroy(id) {
      live.delete(id);
    },
  }).enable();
  return {
    ids,
    backoffs,
    async snapshot() {
      await nextTurn();
      await nextTurn();
      return {
        allocated: ids.length,
        referenced: [...live.values()].filter((ref) => ref.deref()?.hasRef()).length,
      };
    },
    close() {
      hook.disable();
    },
  };
}
