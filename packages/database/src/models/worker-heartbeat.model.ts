// =============================================================================
// Worker Heartbeat Model — Liveness Registry
// =============================================================================

import mongoose, { Schema, Document, Model } from 'mongoose';

export type WorkerStatus = 'starting' | 'ready' | 'draining' | 'stopped';

export interface IWorkerHeartbeatDocument extends Document {
  workerId: string;
  hostname: string;
  pid: number;
  status: WorkerStatus;
  concurrency: number;
  activeJobs: number;
  version: string;
  startedAt: Date;
  lastHeartbeatAt: Date;
}

const workerHeartbeatSchema = new Schema<IWorkerHeartbeatDocument>(
  {
    workerId: { type: String, required: true, unique: true, maxlength: 200 },
    hostname: { type: String, required: true, maxlength: 253 },
    pid: { type: Number, required: true },
    status: {
      type: String,
      enum: ['starting', 'ready', 'draining', 'stopped'],
      default: 'starting',
      index: true,
    },
    concurrency: { type: Number, default: 1 },
    activeJobs: { type: Number, default: 0 },
    version: { type: String, default: '0.1.0' },
    startedAt: { type: Date, default: Date.now },
    lastHeartbeatAt: { type: Date, default: Date.now, index: true },
  },
  { timestamps: false }
);

workerHeartbeatSchema.index({ status: 1, lastHeartbeatAt: -1 });

export const WorkerHeartbeatModel: Model<IWorkerHeartbeatDocument> =
  mongoose.models.WorkerHeartbeat ||
  mongoose.model<IWorkerHeartbeatDocument>('WorkerHeartbeat', workerHeartbeatSchema);
