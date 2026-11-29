import mongoose, { Document, Schema } from 'mongoose';

/**
 * Global model registry entry (P29-5, PRV-01).
 *
 * Public provider/model metadata ONLY — never credentials, never organization
 * data. Unknown facts stay unknown: absent optional fields are exposed as `null`
 * by the catalog service rather than being guessed.
 */
export interface IModelProfileDocument extends Document {
  providerType: 'deepseek' | 'qwen' | 'openai' | 'openai-compatible';
  modelId: string;
  displayName: string;
  capabilities: {
    toolCalling?: boolean | null;
    structuredOutput?: boolean | null;
    streaming?: boolean | null;
    vision?: boolean | null;
    reasoning?: boolean | null;
  };
  limits: { contextWindow?: number | null; maxOutputTokens?: number | null };
  modalities: { input: string[]; output: string[] };
  status: 'available' | 'deprecated' | 'disabled';
  pricing?: {
    inputPer1M?: number | null;
    outputPer1M?: number | null;
    currency: string;
    source: 'manual' | 'provider' | 'unknown';
    updatedAt?: Date | null;
  };
  /** Registry revision: monotonically increasing per entry. */
  registryRevision: number;
  createdAt: Date;
  updatedAt: Date;
}

const modelProfileSchema = new Schema<IModelProfileDocument>(
  {
    providerType: {
      type: String,
      enum: ['deepseek', 'qwen', 'openai', 'openai-compatible'],
      required: true,
      index: true,
    },
    // Deterministic identifier: trimmed, non-empty. Case is preserved (provider
    // model ids are treated as opaque strings) but must be unique per provider.
    modelId: { type: String, required: true, trim: true, minlength: 1, maxlength: 200 },
    displayName: { type: String, required: true, trim: true, maxlength: 200 },
    capabilities: {
      toolCalling: { type: Boolean, default: null },
      structuredOutput: { type: Boolean, default: null },
      streaming: { type: Boolean, default: null },
      vision: { type: Boolean, default: null },
      reasoning: { type: Boolean, default: null },
    },
    limits: {
      contextWindow: { type: Number, default: null, min: 1 },
      maxOutputTokens: { type: Number, default: null, min: 1 },
    },
    modalities: {
      input: { type: [String], default: ['text'] },
      output: { type: [String], default: ['text'] },
    },
    status: {
      type: String,
      enum: ['available', 'deprecated', 'disabled'],
      default: 'available',
      required: true,
      index: true,
    },
    pricing: {
      inputPer1M: { type: Number, default: null, min: 0 },
      outputPer1M: { type: Number, default: null, min: 0 },
      currency: { type: String, default: 'USD', maxlength: 8 },
      source: {
        type: String,
        enum: ['manual', 'provider', 'unknown'],
        default: 'unknown',
      },
      updatedAt: { type: Date, default: null },
    },
    registryRevision: { type: Number, default: 1, min: 1 },
  },
  { timestamps: true }
);

// One entry per (provider, model) — deterministic identity, no duplicates.
modelProfileSchema.index({ providerType: 1, modelId: 1 }, { unique: true });
// Curated listing order/query support.
modelProfileSchema.index({ status: 1, providerType: 1, modelId: 1 });

export const ModelProfileModel = mongoose.model<IModelProfileDocument>(
  'ModelProfile',
  modelProfileSchema
);
