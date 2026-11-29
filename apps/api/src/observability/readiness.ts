// =============================================================================
// Readiness aggregation (P29-2)
// =============================================================================

export interface DependencyStatus {
  status: string;
  latencyMs?: number;
  error?: string;
}

export interface ReadinessCheck {
  name: string;
  required: boolean;
  check: () => Promise<DependencyStatus>;
}

export interface ReadinessResult {
  ready: boolean;
  status: 'ready' | 'not_ready';
  checks: Array<{ name: string; required: boolean; status: string; latencyMs?: number }>;
}

export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('dependency check timed out')), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function evaluateReadiness(
  checks: ReadinessCheck[],
  timeoutMs = 1500
): Promise<ReadinessResult> {
  const results = await Promise.all(
    checks.map(async (check) => {
      try {
        const result = await withTimeout(check.check(), timeoutMs);
        return {
          name: check.name,
          required: check.required,
          status: result.status,
          ...(result.latencyMs !== undefined ? { latencyMs: result.latencyMs } : {}),
        };
      } catch {
        return { name: check.name, required: check.required, status: 'error' };
      }
    })
  );

  const ready = results.every(
    (result) => !result.required || result.status === 'connected' || result.status === 'ok'
  );

  return { ready, status: ready ? 'ready' : 'not_ready', checks: results };
}
