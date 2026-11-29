// =============================================================================
// Agent Message Model — Normalized Conversation History
// =============================================================================

import mongoose, { Schema, Document, Model } from 'mongoose';

export type AgentMessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface IAgentMessageDocument extends Document {
  sessionId: mongoose.Types.ObjectId;
  taskId: mongoose.Types.ObjectId;
  organizationId: mongoose.Types.ObjectId;
  role: AgentMessageRole;
  content: string | null;
  toolCalls?: { id: string; name: string; arguments: Record<string, unknown> }[];
  toolCallId?: string;
  name?: string;
  step: number;
  tokenUsage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    estimatedCostUsd?: number;
  };
  timestamp: Date;
}

const agentMessageSchema = new Schema<IAgentMessageDocument>(
  {
    sessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AgentSession',
      required: true,
      index: true,
    },
    taskId: { type: mongoose.Schema.Types.ObjectId, ref: 'Task', required: true, index: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
    role: {
      type: String,
      enum: ['system', 'user', 'assistant', 'tool'],
      required: true,
    },
    content: { type: String, default: null },
    toolCalls: { type: Schema.Types.Mixed, default: undefined },
    toolCallId: { type: String, default: undefined },
    name: { type: String, default: undefined },
    step: { type: Number, required: true, default: 0 },
    tokenUsage: { type: Schema.Types.Mixed, default: undefined },
    timestamp: { type: Date, default: Date.now },
  },
  { timestamps: false }
);

agentMessageSchema.index({ sessionId: 1, step: 1, timestamp: 1 });

export const AgentMessageModel: Model<IAgentMessageDocument> =
  mongoose.models.AgentMessage ||
  mongoose.model<IAgentMessageDocument>('AgentMessage', agentMessageSchema);
