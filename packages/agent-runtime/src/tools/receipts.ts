// =============================================================================
// Execution Receipts — Idempotency & Audit
// =============================================================================

import { createHash } from 'node:crypto';

export type ReceiptStatus = 'running' | 'completed' | 'failed' | 'interrupted';

export interface ReceiptInput {
  organizationId: string;
  taskId: string;
  sessionId: string;
  employeeId: string;
  toolName: string;
  toolVersion: string;
  argumentsHash: string;
  idempotencyKey: string;
  /** Fencing generation of the attempt that owns this execution. */
  executionGeneration?: number;
}

export interface ReceiptBeginResult {
  receiptId: string;
  /**
   * Present when a receipt for the same idempotency key already exists.
   * `in_flight` means another executor is running it right now.
   */
  duplicate?:
    | { status: 'in_flight' }
    | { status: 'completed'; content?: string }
    | { status: 'failed' | 'interrupted'; errorCode?: string };
}

export interface ReceiptCompletion {
  status: Exclude<ReceiptStatus, 'running'>;
  output?: string;
  errorCode?: string;
  /**
   * The outcome is not proven (aborted after dispatch). Implementations must
   * persist this so an interrupted external effect is never treated as cleanly
   * failed and retried automatically.
   */
  uncertain?: boolean;
}

export interface ReceiptPort {
  begin(input: ReceiptInput): Promise<ReceiptBeginResult>;
  complete(receiptId: string, completion: ReceiptCompletion): Promise<void>;
}

/**
 * Deterministic hash of canonicalized arguments.
 * Key order is normalized so logically identical payloads hash equally.
 */
export function computeArgumentsHash(args: unknown): string {
  return createHash('sha256').update(stableStringify(args)).digest('hex');
}

export function buildIdempotencyKey(parts: {
  organizationId: string;
  taskId: string;
  sessionId: string;
  toolName: string;
  toolVersion: string;
  argumentsHash: string;
}): string {
  return [
    parts.organizationId,
    parts.taskId,
    parts.sessionId,
    `${parts.toolName}@${parts.toolVersion}`,
    parts.argumentsHash,
  ].join(':');
}

/** JSON.stringify with sorted keys (recursively). */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}
