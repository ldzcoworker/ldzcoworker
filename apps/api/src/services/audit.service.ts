// =============================================================================
// Audit Service — Minimal Durable Security Audit (P29-1a)
// =============================================================================
// Audit writes are best-effort: a failed audit must never fail or roll back the
// security action itself, but it must be visible (structured error log) and the
// caller receives `false` so it cannot claim the event was persisted.

import mongoose from 'mongoose';
import { AuditLogModel } from '@ai-coworker/database';
import { getEnvConfig } from '@ai-coworker/config';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('audit');

const SECRET_KEY_PATTERN =
  /pass(word)?|token|secret|cookie|authorization|hash|jwt|csrf|credential|api[-_]?key|private[-_]?key/i;
const MAX_METADATA_BYTES = 4096;
const MAX_STRING = 256;

/** Remove secret-like keys and bound every value. Never throws. */
export function sanitizeAuditMetadata(
  metadata: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!metadata) return undefined;

  const clean = (value: unknown, depth: number): unknown => {
    if (depth > 2) return '[truncated]';
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return value.slice(0, MAX_STRING);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.slice(0, 20).map((v) => clean(v, depth + 1));
    if (typeof value === 'object') {
      const out: Record<string, unknown> = {};
      let keys = 0;
      for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
        if (SECRET_KEY_PATTERN.test(key)) continue;
        if (keys >= 30) break;
        out[key] = clean(inner, depth + 1);
        keys += 1;
      }
      return out;
    }
    return '[unsupported]';
  };

  const result = clean(metadata, 0) as Record<string, unknown>;
  try {
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_METADATA_BYTES) {
      return { truncated: true };
    }
  } catch {
    return { truncated: true };
  }
  return result;
}

export interface AuditEventInput {
  action: string;
  userId?: string;
  organizationId?: string;
  targetType?: string;
  targetId?: string;
  metadata?: Record<string, unknown>;
  ip?: string;
  userAgent?: string;
}

/**
 * Persist one audit event. Never throws and never stalls the caller longer
 * than `AUDIT_WRITE_TIMEOUT_MS` (default 2000 ms).
 *
 * A timed-out write may still land later; callers are told it was not confirmed
 * (false) and must not claim persistence.
 *
 * @returns true when the row was written, false when persistence failed/timed out.
 */
export async function recordAuditEvent(
  input: AuditEventInput,
  options: { timeoutMs?: number } = {}
): Promise<boolean> {
  const metadata = sanitizeAuditMetadata(input.metadata);
  const timeoutMs = options.timeoutMs ?? getEnvConfig().AUDIT_WRITE_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const write = AuditLogModel.create({
      ...(input.organizationId && mongoose.Types.ObjectId.isValid(input.organizationId)
        ? { organizationId: input.organizationId }
        : {}),
      ...(input.userId && mongoose.Types.ObjectId.isValid(input.userId)
        ? { userId: input.userId }
        : {}),
      action: input.action.slice(0, 100),
      ...(input.targetType ? { targetType: input.targetType.slice(0, 64) } : {}),
      ...(input.targetId ? { targetId: input.targetId.slice(0, 128) } : {}),
      ...(metadata ? { metadata } : {}),
      ...(input.ip ? { ip: input.ip.slice(0, 64) } : {}),
      ...(input.userAgent ? { userAgent: input.userAgent.slice(0, 256) } : {}),
      createdAt: new Date(),
    });

    await Promise.race([
      write,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('AUDIT_TIMEOUT')), timeoutMs);
        timer.unref?.();
      }),
    ]);

    return true;
  } catch (error) {
    logger.error(
      {
        auditAction: input.action,
        targetType: input.targetType,
        targetId: input.targetId,
        err: error instanceof Error ? error.message : String(error),
        timeoutMs,
      },
      'audit.persist_failed'
    );
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
