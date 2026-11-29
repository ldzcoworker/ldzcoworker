import mongoose, { Document, Schema } from 'mongoose';

/**
 * Immutable snapshot of an agent (Employee) configuration (P29-4, AGT-02).
 *
 * Every configuration change records one snapshot for the new version, so a run
 * can always be traced to the exact configuration it executed with. Snapshots are
 * append-only: history is never mutated, and "rollback" creates a new version.
 */
export interface IEmployeeVersionDocument extends Document {
  organizationId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  version: number;
  snapshot: Record<string, unknown>;
  changeType: 'create' | 'update' | 'status' | 'backfill' | 'rollback' | 'publish';
  /** Snapshot VALIDITY (not agent lifecycle): active | pending | unavailable. */
  snapshotStatus: 'active' | 'pending' | 'unavailable';
  /** Honest provenance of this revision. */
  source: 'write' | 'reconstructed_current' | 'unavailable' | 'rollback';
  /** Rollback provenance: the version the configuration was copied from. */
  sourceVersion?: number;
  /** sha256 of the canonical execution-relevant configuration. */
  fingerprint: string;
  /** Canonicalization version used when the fingerprint was computed (absent = 1). */
  fingerprintSchemaVersion?: number;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
}

const employeeVersionSchema = new Schema<IEmployeeVersionDocument>(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    employeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Employee',
      required: true,
      index: true,
    },
    version: { type: Number, required: true, min: 1 },
    // Full configuration snapshot (resolved profile + raw legacy fields).
    snapshot: { type: Schema.Types.Mixed, required: true },
    changeType: {
      type: String,
      enum: ['create', 'update', 'status', 'backfill', 'rollback', 'publish'],
      required: true,
    },
    snapshotStatus: {
      type: String,
      enum: ['active', 'pending', 'unavailable'],
      required: true,
      default: 'active',
    },
    source: {
      type: String,
      enum: ['write', 'reconstructed_current', 'unavailable', 'rollback'],
      required: true,
      default: 'write',
    },
    sourceVersion: { type: Number },
    fingerprint: { type: String, required: true },
    fingerprintSchemaVersion: { type: Number, enum: [1, 2], default: undefined },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// One snapshot per (organization, agent, version).
employeeVersionSchema.index({ organizationId: 1, employeeId: 1, version: 1 }, { unique: true });

export const EmployeeVersionModel = mongoose.model<IEmployeeVersionDocument>(
  'EmployeeVersion',
  employeeVersionSchema
);
