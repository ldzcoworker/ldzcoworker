// =============================================================================
// Correlation Context (API) — AsyncLocalStorage
// =============================================================================
// Context is explicit: the API request middleware creates it, queue producers
// serialize the relevant fields into job data, and the worker restores it.
// AsyncLocalStorage never crosses process boundaries by itself.

import { AsyncLocalStorage } from 'node:async_hooks';

export interface LogContext {
  requestId?: string;
  correlationId?: string;
  organizationId?: string;
  userId?: string;
  taskId?: string;
  /** Agent session id — never a refresh-session credential id. */
  sessionId?: string;
  executionGeneration?: number;
  jobId?: string;
  toolCallId?: string;
  receiptId?: string;
  attemptId?: string;
  workerId?: string;
}

const storage = new AsyncLocalStorage<LogContext>();

export function runWithLogContext<T>(context: LogContext, fn: () => T): T {
  return storage.run({ ...context }, fn);
}

export function getLogContext(): LogContext {
  return storage.getStore() ?? {};
}

/** Merge fields into the active context (e.g. after authentication). */
export function patchLogContext(patch: Partial<LogContext>): void {
  const current = storage.getStore();
  if (!current) return;
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      (current as Record<string, unknown>)[key] = value;
    }
  }
}

/** Fields safe to attach to every log record (bounded, non-sensitive). */
export function logContextFields(): Record<string, string | number> {
  const context = getLogContext();
  const fields: Record<string, string | number> = {};
  for (const key of [
    'requestId',
    'correlationId',
    'organizationId',
    'userId',
    'taskId',
    'sessionId',
    'executionGeneration',
    'jobId',
    'toolCallId',
    'receiptId',
    'attemptId',
    'workerId',
  ] as const) {
    const value = context[key];
    if (value !== undefined && value !== '') fields[key] = value;
  }
  return fields;
}
