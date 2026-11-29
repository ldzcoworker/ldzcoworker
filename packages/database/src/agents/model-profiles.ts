import { ModelProfileModel, type IModelProfileDocument } from '../models/model-profile.model.js';

export type RegistryProviderType = IModelProfileDocument['providerType'];
export type RegistryModelStatus = IModelProfileDocument['status'];

export interface ModelProfileRecord {
  providerType: RegistryProviderType;
  modelId: string;
  displayName: string;
  capabilities: IModelProfileDocument['capabilities'];
  limits: IModelProfileDocument['limits'];
  modalities: IModelProfileDocument['modalities'];
  status: RegistryModelStatus;
  pricing?: IModelProfileDocument['pricing'];
  registryRevision: number;
}

function toRecord(doc: IModelProfileDocument): ModelProfileRecord {
  return {
    providerType: doc.providerType,
    modelId: doc.modelId,
    displayName: doc.displayName,
    capabilities: {
      toolCalling: doc.capabilities?.toolCalling ?? null,
      structuredOutput: doc.capabilities?.structuredOutput ?? null,
      streaming: doc.capabilities?.streaming ?? null,
      vision: doc.capabilities?.vision ?? null,
      reasoning: doc.capabilities?.reasoning ?? null,
    },
    limits: {
      contextWindow: doc.limits?.contextWindow ?? null,
      maxOutputTokens: doc.limits?.maxOutputTokens ?? null,
    },
    modalities: {
      input: doc.modalities?.input ?? ['text'],
      output: doc.modalities?.output ?? ['text'],
    },
    status: doc.status,
    ...(doc.pricing
      ? {
          pricing: {
            inputPer1M: doc.pricing.inputPer1M ?? null,
            outputPer1M: doc.pricing.outputPer1M ?? null,
            currency: doc.pricing.currency ?? 'USD',
            source: doc.pricing.source ?? 'unknown',
            updatedAt: doc.pricing.updatedAt ?? null,
          },
        }
      : {}),
    registryRevision: doc.registryRevision ?? 1,
  };
}

/**
 * List registry entries. Global metadata only — never tenant data.
 * Bounded: the caller passes an explicit limit (the API caps it).
 */
export async function listModelProfiles(input: {
  providerType?: RegistryProviderType;
  status?: RegistryModelStatus | 'all';
  limit?: number;
} = {}): Promise<ModelProfileRecord[]> {
  const filter: Record<string, unknown> = {};
  if (input.providerType) filter.providerType = input.providerType;
  if (input.status && input.status !== 'all') filter.status = input.status;

  const docs = await ModelProfileModel.find(filter)
    .sort({ providerType: 1, modelId: 1 })
    .limit(Math.min(Math.max(input.limit ?? 200, 1), 500));

  return docs.map(toRecord);
}

export async function getModelProfile(input: {
  providerType: string;
  modelId: string;
}): Promise<ModelProfileRecord | null> {
  const doc = await ModelProfileModel.findOne({
    providerType: input.providerType,
    modelId: input.modelId,
  });
  return doc ? toRecord(doc) : null;
}

/**
 * Create or update one registry entry (seed / operations path).
 *
 * The identity is `(providerType, modelId)`; `registryRevision` advances on every
 * successful upsert so consumers can detect a changed catalog. No credentials and
 * no tenant identifiers are ever written here.
 */
export async function upsertModelProfile(input: {
  providerType: RegistryProviderType;
  modelId: string;
  displayName: string;
  capabilities?: Partial<ModelProfileRecord['capabilities']>;
  limits?: Partial<ModelProfileRecord['limits']>;
  modalities?: Partial<ModelProfileRecord['modalities']>;
  status?: RegistryModelStatus;
  pricing?: {
    inputPer1M?: number | null;
    outputPer1M?: number | null;
    currency?: string;
    source?: 'manual' | 'provider' | 'unknown';
    updatedAt?: Date | null;
  };
}): Promise<{ created: boolean; record: ModelProfileRecord }> {
  const existing = await ModelProfileModel.findOne({
    providerType: input.providerType,
    modelId: input.modelId,
  });

  if (!existing) {
    const created = await ModelProfileModel.create({
      providerType: input.providerType,
      modelId: input.modelId,
      displayName: input.displayName,
      ...(input.capabilities ? { capabilities: input.capabilities } : {}),
      ...(input.limits ? { limits: input.limits } : {}),
      ...(input.modalities ? { modalities: input.modalities } : {}),
      status: input.status ?? 'available',
      ...(input.pricing ? { pricing: input.pricing } : {}),
      registryRevision: 1,
    });
    return { created: true, record: toRecord(created) };
  }

  const updated = await ModelProfileModel.findOneAndUpdate(
    { _id: existing._id },
    {
      $set: {
        displayName: input.displayName,
        ...(input.capabilities ? { capabilities: { ...existing.capabilities, ...input.capabilities } } : {}),
        ...(input.limits ? { limits: { ...existing.limits, ...input.limits } } : {}),
        ...(input.modalities ? { modalities: { ...existing.modalities, ...input.modalities } } : {}),
        ...(input.status ? { status: input.status } : {}),
        ...(input.pricing ? { pricing: { ...existing.pricing, ...input.pricing } } : {}),
      },
      $inc: { registryRevision: 1 },
    },
    { new: true }
  );

  return { created: false, record: toRecord(updated!) };
}

/** Seed helper for operations/tests. Never overwrites fields it is not given. */
export async function seedModelProfiles(
  entries: Parameters<typeof upsertModelProfile>[0][]
): Promise<{ created: number; updated: number }> {
  let created = 0;
  let updated = 0;
  for (const entry of entries) {
    const result = await upsertModelProfile(entry);
    if (result.created) created += 1;
    else updated += 1;
  }
  return { created, updated };
}

/** Highest registry revision across entries (0 when the registry is empty). */
export async function getRegistryRevision(): Promise<number> {
  const top = await ModelProfileModel.findOne({}).sort({ registryRevision: -1 }).select('registryRevision').lean();
  return top?.registryRevision ?? 0;
}
