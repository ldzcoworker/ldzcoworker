// =============================================================================
// Refresh Session Model — Authoritative Session-Family State (P29-1a)
// =============================================================================
// One document per login/device session. Rotation is a single-document CAS on
// (familyId, currentTokenHash, currentGeneration). Only SHA-256 hashes of
// refresh credentials are stored — never plaintext tokens.

import mongoose, { Schema, Document, Model } from 'mongoose';

export interface IRefreshSessionDocument extends Document {
  userId: mongoose.Types.ObjectId;
  /** Stable identifier embedded in refresh/access tokens as `sid`. */
  familyId: string;
  /** SHA-256 (hex) of the currently valid refresh credential. */
  currentTokenHash: string;
  /** Monotonic rotation generation embedded in the refresh token as `rgen`. */
  currentGeneration: number;
  /** Bounded previous-credential metadata used for legitimate-race recovery. */
  previousTokenHash?: string;
  previousGeneration?: number;
  previousUsedAt?: Date;
  rotationCount: number;
  createdAt: Date;
  lastUsedAt: Date;
  /** Sliding inactivity expiry. */
  expiresAt: Date;
  /** Hard cap on total session lifetime regardless of rotation. */
  absoluteExpiresAt: Date;
  revokedAt?: Date;
  revokedReason?: string;
  ip?: string;
  userAgent?: string;
  /** Last organization the user selected in this session. Selection only — never authorization. */
  lastOrganizationId?: mongoose.Types.ObjectId;
}

const refreshSessionSchema = new Schema<IRefreshSessionDocument>(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    familyId: { type: String, required: true, unique: true, maxlength: 64 },
    currentTokenHash: { type: String, required: true, unique: true, maxlength: 128 },
    currentGeneration: { type: Number, required: true, default: 0, min: 0 },
    previousTokenHash: { type: String, default: undefined, maxlength: 128 },
    previousGeneration: { type: Number, default: undefined },
    previousUsedAt: { type: Date, default: undefined },
    rotationCount: { type: Number, required: true, default: 0, min: 0 },
    lastUsedAt: { type: Date, required: true, default: Date.now },
    expiresAt: { type: Date, required: true },
    absoluteExpiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: undefined },
    revokedReason: { type: String, default: undefined, maxlength: 200 },
    ip: { type: String, default: undefined, maxlength: 64 },
    userAgent: { type: String, default: undefined, maxlength: 256 },
    lastOrganizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      default: undefined,
    },
  },
  {
    timestamps: false,
    toJSON: {
      transform: (_doc: any, ret: any) => {
        delete ret.currentTokenHash;
        delete ret.previousTokenHash;
        delete ret.__v;
        return ret;
      },
    },
  }
);

refreshSessionSchema.index({ userId: 1, revokedAt: 1, lastUsedAt: -1 });
// Sessions are removed automatically after inactivity expiry (Mongo TTL monitor
// runs roughly once per minute; authorization checks expiresAt explicitly too).
refreshSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const RefreshSessionModel: Model<IRefreshSessionDocument> =
  mongoose.models.RefreshSession ||
  mongoose.model<IRefreshSessionDocument>('RefreshSession', refreshSessionSchema);
