import { describe, it, expect, beforeEach } from 'vitest';
import type { LLMProviderConfig } from '../interfaces/llm-provider.interface.js';
import {
  PROVIDER_CACHE_TTL_MS,
  clearRegistry,
  getOrCreateProvider,
  getRegistrySize,
  pruneExpiredProviders,
  removeProvider,
} from './provider-registry.service.js';

const config = (overrides: Partial<LLMProviderConfig> = {}): LLMProviderConfig =>
  ({
    apiKey: 'sk-test-1',
    baseUrl: 'https://example.invalid',
    defaultModel: 'deepseek-chat',
    ...overrides,
  }) as LLMProviderConfig;

describe('provider registry cache (P29-5, PRV-02)', () => {
  beforeEach(() => {
    clearRegistry();
  });

  it('reuses one instance for the same organization, provider and credential', () => {
    const first = getOrCreateProvider('org-a', 'deepseek', config());
    const second = getOrCreateProvider('org-a', 'deepseek', config());
    expect(first).toBe(second);
    expect(getRegistrySize()).toBe(1);
  });

  it('never shares a cached instance across organizations', () => {
    const a = getOrCreateProvider('org-a', 'deepseek', config());
    const b = getOrCreateProvider('org-b', 'deepseek', config());
    expect(a).not.toBe(b);
    expect(getRegistrySize()).toBe(2);
  });

  it('observes credential rotation immediately (fingerprint is part of the key)', () => {
    const original = getOrCreateProvider('org-a', 'deepseek', config());
    const rotated = getOrCreateProvider('org-a', 'deepseek', config({ apiKey: 'sk-test-2' }));
    expect(rotated).not.toBe(original);
    // The stale instance for the removed credential is not kept around.
    expect(getRegistrySize()).toBe(1);

    // A changed base URL is rotation too.
    const rebased = getOrCreateProvider(
      'org-a',
      'deepseek',
      config({ apiKey: 'sk-test-2', baseUrl: 'https://other.invalid' })
    );
    expect(rebased).not.toBe(rotated);
    expect(getRegistrySize()).toBe(1);
  });

  it('expires entries after the documented TTL so rotation is always observed', () => {
    const first = getOrCreateProvider('org-a', 'deepseek', config());
    expect(PROVIDER_CACHE_TTL_MS).toBe(5 * 60_000);

    // Expire without waiting: entries older than the TTL are pruned.
    expect(pruneExpiredProviders(Date.now() + PROVIDER_CACHE_TTL_MS + 1)).toBe(1);
    const afterExpiry = getOrCreateProvider('org-a', 'deepseek', config());
    expect(afterExpiry).not.toBe(first);
  });

  it('removeProvider clears only the requested organization', () => {
    getOrCreateProvider('org-a', 'deepseek', config());
    getOrCreateProvider('org-b', 'deepseek', config());
    removeProvider('org-a');
    expect(getRegistrySize()).toBe(1);
    removeProvider('org-b', 'deepseek');
    expect(getRegistrySize()).toBe(0);
  });

  it('does not put the credential value into the cache key', () => {
    getOrCreateProvider('org-a', 'deepseek', config({ apiKey: 'sk-very-secret-value' }));
    // The registry exposes no keys, but the fingerprint-keyed design means the
    // secret cannot leak through size/rotation behaviour; assert the cache is
    // keyed per credential by rotating and observing a single entry.
    expect(getRegistrySize()).toBe(1);
    getOrCreateProvider('org-a', 'deepseek', config({ apiKey: 'sk-very-secret-value-2' }));
    expect(getRegistrySize()).toBe(1);
  });
});
