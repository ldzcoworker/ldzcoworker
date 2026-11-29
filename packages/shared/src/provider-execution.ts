import { ProviderFallbackCandidateSchema, ProviderFallbackPolicySchema } from './schemas/index.js';

const objectId = /^[0-9a-f]{24}$/;
export function parseProviderExecution(marker: string) {
  if (objectId.test(marker)) return { version: 1, sessionId: marker } as const;
  const match = /^v2:([0-9a-f]{24}):([0-9a-f]{24}):([1-9]\d*):([0-9a-f]{64})$/.exec(marker);
  if (!match || !Number.isSafeInteger(Number(match[3])))
    throw new Error('UNKNOWN_PROVIDER_PROTOCOL');
  return {
    version: 2,
    sessionId: match[1]!,
    employeeId: match[2]!,
    employeeVersion: Number(match[3]),
    fingerprint: match[4]!,
  } as const;
}

export function readProviderPolicy(snapshot: Record<string, unknown>, version: number) {
  if (version !== 1 && version !== 2) throw new Error('UNKNOWN_FINGERPRINT_VERSION');
  if (version === 1 && snapshot.providerFallback !== undefined)
    throw new Error('UNSIGNED_V1_POLICY');
  const primary = ProviderFallbackCandidateSchema.safeParse({
    providerType: snapshot.providerType,
    modelId: snapshot.modelName,
  });
  const parsed = ProviderFallbackPolicySchema.safeParse(
    snapshot.providerFallback === undefined ? {} : snapshot.providerFallback
  );
  if (
    !primary.success ||
    primary.data.modelId !== snapshot.modelName ||
    !parsed.success ||
    parsed.data.candidates.some(
      (c) => c.providerType === primary.data.providerType && c.modelId === primary.data.modelId
    )
  )
    throw new Error('INVALID_PINNED_POLICY');
  return { primary: primary.data, policy: parsed.data };
}
