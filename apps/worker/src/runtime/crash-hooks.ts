// =============================================================================
// Deterministic crash barriers — TEST ONLY (P29-3g.6)
// =============================================================================
// Minimal, env-gated barriers used solely by the process-level crash tests. They
// let a child worker pause at an exact durable boundary so the parent can SIGKILL
// it there. There is no network endpoint, no user/task-controlled switch, and no
// behaviour change whatsoever unless BOTH conditions hold:
//
//     NODE_ENV === 'test'  AND  CRASH_HOOKS === '1'
//
// The only observable effect is a single line on stdout
// (`CRASH_BARRIER:<name>`) followed by a never-resolving promise, so the process
// can only be ended by the parent.
//
// Security: CRASH_HOOKS is an environment variable of the process launch, never
// derived from task input, tool arguments, approvals or any API call. Production
// images do not set it, and NODE_ENV is not 'test' in production.

const ENABLED = process.env.NODE_ENV === 'test' && process.env.CRASH_HOOKS === '1';

export function crashHooksEnabled(): boolean {
  return ENABLED;
}

/**
 * Pause forever after announcing the barrier on stdout. Used only when
 * `crashHooksEnabled()` is true; callers must guard the call.
 */
export function crashBarrier(name: string): Promise<never> {
  process.stdout.write(`CRASH_BARRIER:${name}\n`);
  return new Promise<never>(() => {
    /* intentionally never resolves: the parent SIGKILLs this process */
  });
}

/**
 * Ordinal-gated barrier: fires only on the N-th invocation of a named point
 * within this process. Deterministic for a scripted provider/tool sequence.
 */
export function createOrdinalBarrier(ordinal: number): () => boolean {
  let seen = 0;
  return () => {
    seen += 1;
    return seen === ordinal;
  };
}
