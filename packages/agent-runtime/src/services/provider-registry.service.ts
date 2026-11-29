// =============================================================================
// Provider Registry — Manages Active Provider Instances
// =============================================================================
// Caches provider instances per organization to avoid re-creating them.
//
// Cache safety (P29-5, PRV-02):
//  • the key includes a SHA-256 fingerprint of the credential material, so a
//    rotated key/baseUrl can never be served from a stale entry, and entries are
//    never shared across organizations;
//  • entries expire after a bounded TTL, so rotation (or an updated default
//    model) is observed even when the fingerprint is unchanged;
//  • only the instance lives in memory — no plaintext secret is stored in the
//    cache key, a log line or an error.

import crypto from 'node:crypto';
import type { ILLMProvider, LLMProviderConfig } from '../interfaces/llm-provider.interface.js';
import type { LLMProviderType } from '@ai-coworker/shared';
import { createProvider } from './provider-factory.service.js';

/** Documented rotation window: a changed credential is visible within this TTL. */
export const PROVIDER_CACHE_TTL_MS = 5 * 60_000;

interface CacheEntry {
  provider: ILLMProvider;
  fingerprint: string;
  expiresAt: number;
}

const registry = new Map<string, CacheEntry>();

/**
 * Non-reversible fingerprint of the credential material. Never log or persist it
 * outside this module; it exists only to detect rotation.
 */
function credentialFingerprint(config: LLMProviderConfig): string {
  const material = `${config.apiKey ?? ''}|${config.baseUrl ?? ''}|${config.defaultModel ?? ''}`;
  return crypto.createHash('sha256').update(material).digest('hex').slice(0, 32);
}

/** Cache key: org + provider + credential fingerprint (never the secret itself). */
function cacheKey(orgId: string, providerType: LLMProviderType, fingerprint: string): string {
  return `${orgId}:${providerType}:${fingerprint}`;
}

export function getOrCreateProvider(
  orgId: string,
  providerType: LLMProviderType,
  config: LLMProviderConfig
): ILLMProvider {
  const fingerprint = credentialFingerprint(config);
  const key = cacheKey(orgId, providerType, fingerprint);
  const now = Date.now();

  const existing = registry.get(key);
  if (existing && existing.expiresAt > now) return existing.provider;
  if (existing) registry.delete(key);

  // Drop any entry for the same org+provider with a different fingerprint: a
  // rotated credential must not keep an old instance alive.
  for (const [otherKey, entry] of registry) {
    if (otherKey.startsWith(`${orgId}:${providerType}:`) && entry.fingerprint !== fingerprint) {
      registry.delete(otherKey);
    }
  }

  const provider = createProvider(providerType, config);
  registry.set(key, { provider, fingerprint, expiresAt: now + PROVIDER_CACHE_TTL_MS });
  return provider;
}

/** Remove every cached instance for an organization (or one provider type). */
export function removeProvider(orgId: string, providerType?: LLMProviderType): void {
  const prefix = providerType ? `${orgId}:${providerType}:` : `${orgId}:`;
  for (const key of registry.keys()) {
    if (key.startsWith(prefix)) registry.delete(key);
  }
}

export function clearRegistry(): void {
  registry.clear();
}

export function getRegistrySize(): number {
  return registry.size;
}

/** Test/ops helper: drop expired entries without waiting for a lookup. */
export function pruneExpiredProviders(now: number = Date.now()): number {
  let pruned = 0;
  for (const [key, entry] of registry) {
    if (entry.expiresAt <= now) {
      registry.delete(key);
      pruned += 1;
    }
  }
  return pruned;
}