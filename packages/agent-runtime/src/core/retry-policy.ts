// =============================================================================
// Retry Policy — Bounded Retries with Exponential Backoff + Jitter
// =============================================================================
// Moved into the runtime package (P29-3g.4) so the Agent Loop can own the ONE
// authoritative retry layer. The worker module re-exports this file for
// backwards compatibility.
//
// Failures are classified so that permission/validation/approval errors are
// never retried, and non-idempotent work is never replayed blindly.

export type FailureClass = 'retryable' | 'permanent';

export interface RetryPolicyOptions {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** 0..1 fraction of the delay added as random jitter. */
  jitterRatio: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicyOptions = {
  maxAttempts: 3,
  baseDelayMs: 500,
  maxDelayMs: 15_000,
  jitterRatio: 0.2,
};

/** Error codes that must never be retried. */
const PERMANENT_CODES = new Set([
  'INVALID_ARGUMENTS',
  'UNKNOWN_TOOL',
  'TOOL_DISABLED',
  'TOOL_NOT_ENABLED',
  'TOOL_NOT_ALLOWED_FOR_EMPLOYEE',
  'RISK_EXCEEDED',
  'APPROVAL_REQUIRED',
  'NON_IDEMPOTENT_RETRY_BLOCKED',
  'DUPLICATE_IN_FLIGHT',
  'VALIDATION_ERROR',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'INVALID_STATE_TRANSITION',
  'TOKEN_EXPIRED',
  'TOKEN_INVALID',
]);

/** Error codes / errno values considered transient. */
const RETRYABLE_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'RATE_LIMITED',
  'LLM_PROVIDER_ERROR',
  'DATABASE_ERROR',
  'REDIS_ERROR',
  'STORAGE_ERROR',
  'TOOL_TIMEOUT',
]);

export class RetryExhaustedError extends Error {
  public readonly attempts: number;
  public readonly lastError: unknown;

  constructor(attempts: number, lastError: unknown) {
    super(`Retry exhausted after ${attempts} attempt(s)`);
    this.name = 'RetryExhaustedError';
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

/**
 * Classify a failure. Unknown errors default to `permanent`: retrying an
 * unknown failure can duplicate side effects.
 */
export function classifyFailure(error: unknown): FailureClass {
  if (!error || typeof error !== 'object') return 'permanent';

  const candidate = error as {
    code?: string;
    name?: string;
    retryable?: boolean;
    status?: number;
    statusCode?: number;
  };

  if (typeof candidate.retryable === 'boolean') {
    return candidate.retryable ? 'retryable' : 'permanent';
  }

  if (candidate.code && PERMANENT_CODES.has(candidate.code)) return 'permanent';
  if (candidate.code && RETRYABLE_CODES.has(candidate.code)) return 'retryable';

  const status = candidate.status ?? candidate.statusCode;
  if (typeof status === 'number') {
    if (status === 408 || status === 429) return 'retryable';
    if (status >= 500) return 'retryable';
    if (status >= 400) return 'permanent';
  }

  const name = candidate.name ?? '';
  if (name === 'ProviderRateLimitError' || name === 'ProviderTimeoutError') return 'retryable';
  if (name === 'ProviderAuthError' || name === 'ProviderModelError') return 'permanent';
  if (name === 'ProviderContextLengthError') return 'permanent';

  return 'permanent';
}

/** Exponential backoff with full jitter applied to a fraction of the delay. */
export function computeBackoffDelay(
  attempt: number,
  options: RetryPolicyOptions,
  random: () => number = Math.random
): number {
  const exponent = Math.max(0, attempt - 1);
  const base = Math.min(options.baseDelayMs * Math.pow(2, exponent), options.maxDelayMs);
  const jitter = base * options.jitterRatio * random();
  return Math.round(base + jitter);
}

export interface RetryOutcome<T> {
  value: T;
  attempts: number;
  totalDelayMs: number;
}

export interface RetryDeps {
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
}

/**
 * Run `fn` with bounded retries.
 * Permanent failures throw immediately; retryable failures back off.
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  options: Partial<RetryPolicyOptions> = {},
  deps: RetryDeps = {}
): Promise<RetryOutcome<T>> {
  const policy: RetryPolicyOptions = { ...DEFAULT_RETRY_POLICY, ...options };
  if (policy.maxAttempts < 1) throw new Error('maxAttempts must be >= 1');

  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = deps.random ?? Math.random;

  let totalDelayMs = 0;
  let lastError: unknown;

  for (let attempt = 1; attempt <= policy.maxAttempts; attempt += 1) {
    try {
      const value = await fn(attempt);
      return { value, attempts: attempt, totalDelayMs };
    } catch (error) {
      lastError = error;

      if (classifyFailure(error) === 'permanent') throw error;

      if (attempt >= policy.maxAttempts) break;

      const delayMs = computeBackoffDelay(attempt, policy, random);
      totalDelayMs += delayMs;
      deps.onRetry?.({ attempt, delayMs, error });
      await sleep(delayMs);
    }
  }

  throw new RetryExhaustedError(policy.maxAttempts, lastError);
}


// -----------------------------------------------------------------------------
// P29-3 — Explicit retry taxonomy (superset of the legacy retryable/permanent)
// -----------------------------------------------------------------------------

export type RetryDecision =
  | 'retry'
  | 'rate_limited'
  | 'permanent'
  | 'ownership_lost'
  | 'approval_required'
  | 'budget_exhausted'
  | 'uncertain'
  | 'cancelled';

const OWNERSHIP_CODES = new Set([
  'EXECUTION_FENCE_LOST',
  'STALE_EXECUTION',
  'NOT_OWNER',
  'WORKER_NOT_LIVE',
  'FENCED',
]);

const BUDGET_CODES = new Set([
  'MAX_TURNS_EXCEEDED',
  'MAX_TOOL_CALLS_EXCEEDED',
  'MAX_PROVIDER_CALLS_EXCEEDED',
  'TOKEN_BUDGET_EXCEEDED',
  'COST_BUDGET_EXCEEDED',
  'EXECUTION_DEADLINE_EXCEEDED',
  'LIMIT_REACHED',
]);

const UNCERTAIN_CODES = new Set(['TOOL_OUTCOME_UNCERTAIN', 'NON_IDEMPOTENT_RETRY_BLOCKED']);

export interface RetryClassification {
  decision: RetryDecision;
  retryAfterMs?: number;
}

/** Classify a failure for retry policy decisions (P29-3). */
export function classifyRetryDecision(error: unknown): RetryClassification {
  if (!error || typeof error !== 'object') return { decision: 'permanent' };
  const candidate = error as {
    code?: string;
    name?: string;
    status?: number;
    statusCode?: number;
    retryable?: boolean;
    retryAfterMs?: number;
    retryAfter?: number;
    limitType?: string;
  };

  if (candidate.name === 'AbortError' || candidate.code === 'ABORT_ERR') {
    return { decision: 'cancelled' };
  }
  if (candidate.name === 'CancelledError') return { decision: 'cancelled' };
  if (candidate.code && UNCERTAIN_CODES.has(candidate.code)) return { decision: 'uncertain' };
  if (candidate.code && BUDGET_CODES.has(candidate.code)) return { decision: 'budget_exhausted' };
  if (candidate.limitType) return { decision: 'budget_exhausted' };
  if (candidate.code && OWNERSHIP_CODES.has(candidate.code)) {
    return { decision: 'ownership_lost' };
  }
  if (candidate.code === 'APPROVAL_REQUIRED' || candidate.name === 'ApprovalRequiredError') {
    return { decision: 'approval_required' };
  }

  const retryAfterMs =
    typeof candidate.retryAfterMs === 'number'
      ? candidate.retryAfterMs
      : typeof candidate.retryAfter === 'number'
        ? candidate.retryAfter
        : undefined;

  const status = candidate.status ?? candidate.statusCode;
  if (status === 429) {
    return { decision: 'rate_limited', ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  }
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408) {
    return { decision: 'permanent' };
  }
  if (status === 408 || (typeof status === 'number' && status >= 500)) {
    return { decision: 'retry', ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  }
  if (candidate.name === 'ProviderRateLimitError') {
    return { decision: 'rate_limited', ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  }
  if (candidate.name === 'ProviderTimeoutError') return { decision: 'retry', ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  if (candidate.name === 'ProviderAuthError') return { decision: 'permanent' };
  if (candidate.name === 'ProviderModelError') return { decision: 'permanent' };
  if (candidate.name === 'ProviderContextLengthError') return { decision: 'permanent' };

  if (candidate.code) {
    if (PERMANENT_CODES.has(candidate.code)) return { decision: 'permanent' };
    if (RETRYABLE_CODES.has(candidate.code)) {
      return { decision: 'retry', ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
    }
  }

  // Unknown failures may have produced side effects: never auto-retry.
  return { decision: 'uncertain' };
}

export class RetryDeadlineError extends Error {
  constructor(message = 'Retry deadline exceeded') {
    super(message);
    this.name = 'RetryDeadlineError';
  }
}

export interface DeadlineRetryOptions {
  /** Absolute epoch milliseconds; absolute across worker recovery/polls. */
  deadlineAt?: number;
  signal?: AbortSignal;
  policy?: Partial<RetryPolicyOptions>;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

/**
 * Deadline/cancellation-aware retry:
 *  • never sleeps past the absolute deadline;
 *  • respects AbortSignal during backoff;
 *  • honours Retry-After for rate limits;
 *  • never retries uncertain/permanent/ownership/budget/approval/ cancellation.
 */
export async function withRetryDeadline<T>(
  fn: (attempt: number) => Promise<T>,
  options: DeadlineRetryOptions = {}
): Promise<RetryOutcome<T>> {
  const policy: RetryPolicyOptions = { ...DEFAULT_RETRY_POLICY, ...options.policy };
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = options.random ?? Math.random;

  let totalDelayMs = 0;
  let lastError: unknown;

  for (let attempt = 1; attempt <= policy.maxAttempts; attempt += 1) {
    if (options.signal?.aborted) throw new RetryDeadlineError('Retry cancelled');
    if (options.deadlineAt !== undefined && now() >= options.deadlineAt) {
      throw new RetryDeadlineError();
    }

    try {
      const value = await fn(attempt);
      return { value, attempts: attempt, totalDelayMs };
    } catch (error) {
      lastError = error;
      const classification = classifyRetryDecision(error);
      if (
        classification.decision === 'permanent' ||
        classification.decision === 'ownership_lost' ||
        classification.decision === 'approval_required' ||
        classification.decision === 'budget_exhausted' ||
        classification.decision === 'uncertain' ||
        classification.decision === 'cancelled'
      ) {
        throw error;
      }

      if (attempt >= policy.maxAttempts) break;

      let delayMs = classification.retryAfterMs ?? computeBackoffDelay(attempt, policy, random);
      if (classification.decision === 'rate_limited' && classification.retryAfterMs === undefined) {
        delayMs = computeBackoffDelay(attempt, policy, random);
      }
      if (options.deadlineAt !== undefined && now() + delayMs >= options.deadlineAt) {
        throw new RetryDeadlineError();
      }

      totalDelayMs += delayMs;
      options.onRetry?.({ attempt, delayMs, error });
      await sleep(delayMs);
    }
  }

  throw new RetryExhaustedError(policy.maxAttempts, lastError);
}
