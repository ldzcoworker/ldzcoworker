import { describe, it, expect } from 'vitest';
import { ProviderFallbackPolicySchema } from './index.js';

const candidate = (providerType: string, modelId: string) => ({ providerType, modelId });

describe('ProviderFallbackPolicySchema (P29-5.2A)', () => {
  it('defaults to a disabled, empty policy', () => {
    const parsed = ProviderFallbackPolicySchema.parse({});
    expect(parsed).toEqual({ enabled: false, candidates: [] });
  });

  it('accepts one, two and three candidates', () => {
    for (const count of [1, 2, 3]) {
      const parsed = ProviderFallbackPolicySchema.parse({
        enabled: true,
        candidates: [
          candidate('qwen', 'qwen-max'),
          candidate('openai', 'gpt-4o-mini'),
          candidate('openai-compatible', 'local-1'),
        ].slice(0, count),
      });
      expect(parsed.candidates).toHaveLength(count);
    }
  });

  it('rejects four candidates', () => {
    const result = ProviderFallbackPolicySchema.safeParse({
      enabled: true,
      candidates: [
        candidate('qwen', 'qwen-max'),
        candidate('qwen', 'qwen-plus'),
        candidate('openai', 'gpt-4o-mini'),
        candidate('openai', 'gpt-4o'),
      ],
    });
    expect(result.success).toBe(false);
  });

  it('rejects duplicate candidate identities', () => {
    const result = ProviderFallbackPolicySchema.safeParse({
      enabled: true,
      candidates: [candidate('qwen', 'qwen-max'), candidate('qwen', 'qwen-max')],
    });
    expect(result.success).toBe(false);
  });

  it('rejects an unsupported provider and an empty model id', () => {
    expect(
      ProviderFallbackPolicySchema.safeParse({
        enabled: true,
        candidates: [candidate('not-a-provider', 'x')],
      }).success
    ).toBe(false);
    expect(
      ProviderFallbackPolicySchema.safeParse({
        enabled: true,
        candidates: [candidate('qwen', '   ')],
      }).success
    ).toBe(false);
  });

  it('rejects malformed and unknown nested fields', () => {
    expect(
      ProviderFallbackPolicySchema.safeParse({ enabled: true, candidates: [{ providerType: 'qwen' }] }).success
    ).toBe(false);
    expect(
      ProviderFallbackPolicySchema.safeParse({ enabled: true, candidates: 'qwen-max' }).success
    ).toBe(false);
    expect(
      ProviderFallbackPolicySchema.safeParse({
        enabled: true,
        candidates: [candidate('qwen', 'qwen-max')],
        unknownField: true,
      }).success
    ).toBe(false);
    expect(
      ProviderFallbackPolicySchema.safeParse({
        enabled: true,
        candidates: [{ ...candidate('qwen', 'qwen-max'), extra: 1 }],
      }).success
    ).toBe(false);
  });

  it('keeps candidates while disabled but never implies automatic fallback', () => {
    const parsed = ProviderFallbackPolicySchema.parse({
      enabled: false,
      candidates: [candidate('qwen', 'qwen-max')],
    });
    expect(parsed.enabled).toBe(false);
    expect(parsed.candidates).toHaveLength(1);
  });
});
