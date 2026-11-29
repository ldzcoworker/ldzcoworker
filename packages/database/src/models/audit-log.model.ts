// =============================================================================
// Audit Log Model — Durable Security/Admin Audit (P29-1a foundation)
// =============================================================================
// Minimal, bounded, sanitized records. Never stores tokens, cookies, passwords,
// authorization headers or CSRF secrets. P29-1b extends this to admin actions.

import mongoose, { Schema, Document, Model } from 'mongoose';

export const AUDIT_ACTIONS = [
  'session.created',
  'session.refreshed',
  'session.revoked',
  'session.reuse_detected',
  'sessions.revoked_all',
  'session.security_failure',
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export interface IAuditLogDocument extends Document {
  /** Nullable: user-level security events may not belong to one organization. */
  organizationId?: mongoose.Types.ObjectId;
  userId?: mongoose.Types.ObjectId;
  action: string;
  targetType?: string;
  targetId?: string;
  /** Sanitized, bounded metadata (≤4 KB, secret-like keys removed). */
  metadata?: Record<string, unknown>;
  ip?: string;
  userAgent?: string;
  createdAt: Date;
}

const auditLogSchema = new Schema<IAuditLogDocument>(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      default: undefined,
    },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: undefined },
    action: { type: String, required: true, maxlength: 100, index: true },
    targetType: { type: String, default: undefined, maxlength: 64 },
    targetId: { type: String, default: undefined, maxlength: 128 },
    metadata: { type: Schema.Types.Mixed, default: undefined },
    ip: { type: String, default: undefined, maxlength: 64 },
    userAgent: { type: String, default: undefined, maxlength: 256 },
    createdAt: { type: Date, required: true, default: Date.now },
  },
  { timestamps: false }
);

auditLogSchema.index({ organizationId: 1, createdAt: -1 });
auditLogSchema.index({ userId: 1, createdAt: -1 });
auditLogSchema.index({ action: 1, createdAt: -1 });
// Retain security audit for 180 days.
auditLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 180 * 24 * 60 * 60 });

export const AuditLogModel: Model<IAuditLogDocument> =
  mongoose.models.AuditLog || mongoose.model<IAuditLogDocument>('AuditLog', auditLogSchema);
