// =============================================================================
// Approval Model — Human Authorization Requests
// =============================================================================

import mongoose, { Schema, Document, Model } from 'mongoose';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled';

export interface IApprovalDocument extends Document {
  organizationId: mongoose.Types.ObjectId;
  taskId: mongoose.Types.ObjectId;
  sessionId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  toolName: string;
  toolVersion: string;
  toolCallId?: string;
  arguments: Record<string, unknown>;
  riskLevel: string;
  reason: string;
  status: ApprovalStatus;
  requestedAt: Date;
  expiresAt: Date;
  decidedAt?: Date;
  decidedBy?: mongoose.Types.ObjectId;
  decisionNote?: string;
  consumedAt?: Date;
  /** Grant claim: an execution attempt started but may not have finished. */
  claimedAt?: Date;
  claimedGeneration?: number;
  claimedSessionId?: mongoose.Types.ObjectId;
  claimedToolCallId?: string;
}

const approvalSchema = new Schema<IApprovalDocument>(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    taskId: { type: mongoose.Schema.Types.ObjectId, ref: 'Task', required: true, index: true },
    sessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'AgentSession', required: true },
    employeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
    toolName: { type: String, required: true, maxlength: 200 },
    toolVersion: { type: String, required: true, maxlength: 50 },
    toolCallId: { type: String, default: undefined },
    arguments: { type: Schema.Types.Mixed, default: {} },
    riskLevel: { type: String, required: true },
    reason: { type: String, required: true, maxlength: 1000 },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected', 'expired', 'cancelled'],
      default: 'pending',
      index: true,
    },
    requestedAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
    decidedAt: { type: Date, default: undefined },
    decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: undefined },
    decisionNote: { type: String, default: undefined, maxlength: 2000 },
    consumedAt: { type: Date, default: undefined },
    claimedAt: { type: Date, default: undefined },
    claimedGeneration: { type: Number, default: undefined },
    claimedSessionId: { type: mongoose.Schema.Types.ObjectId, default: undefined },
    claimedToolCallId: { type: String, default: undefined, maxlength: 200 },
  },
  {
    timestamps: false,
    toJSON: {
      transform: (_doc: any, ret: any) => {
        if (ret.__v !== undefined) delete ret.__v;
        return ret;
      },
    },
  }
);

approvalSchema.index({ organizationId: 1, status: 1, requestedAt: -1 });
approvalSchema.index({ taskId: 1, status: 1 });

export const ApprovalModel: Model<IApprovalDocument> =
  mongoose.models.Approval || mongoose.model<IApprovalDocument>('Approval', approvalSchema);
