// =============================================================================
// Agent Execution Step Model — Step-Level Audit Trail
// =============================================================================

import mongoose, { Schema, Document, Model } from 'mongoose';

export type AgentStepType = 'llm' | 'tool';
export type AgentStepStatus = 'completed' | 'failed';

export interface IAgentExecutionStepDocument extends Document {
  sessionId: mongoose.Types.ObjectId;
  taskId: mongoose.Types.ObjectId;
  organizationId: mongoose.Types.ObjectId;
  stepNumber: number;
  stepType: AgentStepType;
  status: AgentStepStatus;
  input?: Record<string, unknown>;
  output?: Record<string, unknown>;
  error?: string;
  startedAt: Date;
  completedAt: Date;
}

const agentExecutionStepSchema = new Schema<IAgentExecutionStepDocument>(
  {
    sessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AgentSession',
      required: true,
      index: true,
    },
    taskId: { type: mongoose.Schema.Types.ObjectId, ref: 'Task', required: true, index: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
    stepNumber: { type: Number, required: true },
    stepType: { type: String, enum: ['llm', 'tool'], required: true },
    status: { type: String, enum: ['completed', 'failed'], required: true },
    input: { type: Schema.Types.Mixed, default: undefined },
    output: { type: Schema.Types.Mixed, default: undefined },
    error: { type: String, default: undefined, maxlength: 2000 },
    startedAt: { type: Date, required: true },
    completedAt: { type: Date, required: true },
  },
  { timestamps: false }
);

agentExecutionStepSchema.index({ sessionId: 1, stepNumber: 1 });
agentExecutionStepSchema.index({ taskId: 1, startedAt: 1 });

export const AgentExecutionStepModel: Model<IAgentExecutionStepDocument> =
  mongoose.models.AgentExecutionStep ||
  mongoose.model<IAgentExecutionStepDocument>('AgentExecutionStep', agentExecutionStepSchema);
