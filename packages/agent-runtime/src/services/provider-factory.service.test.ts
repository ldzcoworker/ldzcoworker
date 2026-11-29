// =============================================================================
// Provider Factory & Registry Tests
// =============================================================================

import { describe, it, expect, beforeEach } from 'vitest';
import { createProvider } from './provider-factory.service.js';
import {
  getOrCreateProvider,
  removeProvider,
  clearRegistry,
  getRegistrySize,
} from './provider-registry.service.js';
import { DeepSeekAdapter } from '../adapters/deepseek.adapter.js';
import { QwenAdapter } from '../adapters/qwen.adapter.js';
import { OpenAIAdapter } from '../adapters/openai.adapter.js';
import { OpenAICompatibleAdapter } from '../adapters/openai-compatible.adapter.js';

const testConfig = { apiKey: 'test-key' };

describe('Provider Factory', () => {
  it('should create DeepSeek adapter', () => {
    const provider = createProvider('deepseek', testConfig);
    expect(provider).toBeInstanceOf(DeepSeekAdapter);
    expect(provider.providerId).toBe('deepseek');
  });

  it('should create Qwen adapter', () => {
    const provider = createProvider('qwen', testConfig);
    expect(provider).toBeInstanceOf(QwenAdapter);
    expect(provider.providerId).toBe('qwen');
  });

  it('should create OpenAI adapter', () => {
    const provider = createProvider('openai', testConfig);
    expect(provider).toBeInstanceOf(OpenAIAdapter);
    expect(provider.providerId).toBe('openai');
  });

  it('should create OpenAI-compatible adapter with baseUrl', () => {
    const provider = createProvider('openai-compatible', {
      ...testConfig,
      baseUrl: 'https://custom.api.com/v1',
    });
    expect(provider).toBeInstanceOf(OpenAICompatibleAdapter);
    expect(provider.providerId).toBe('openai-compatible');
  });

  it('should throw for openai-compatible without baseUrl', () => {
    expect(() => createProvider('openai-compatible', testConfig)).toThrow(
      'baseUrl'
    );
  });
});

describe('Provider Registry', () => {
  beforeEach(() => {
    clearRegistry();
  });

  it('should cache and return same provider instance', () => {
    const p1 = getOrCreateProvider('org1', 'deepseek', testConfig);
    const p2 = getOrCreateProvider('org1', 'deepseek', testConfig);
    expect(p1).toBe(p2); // Same reference
  });

  it('should return different instances for different orgs', () => {
    const p1 = getOrCreateProvider('org1', 'deepseek', testConfig);
    const p2 = getOrCreateProvider('org2', 'deepseek', testConfig);
    expect(p1).not.toBe(p2);
  });

  it('should return different instances for different providers', () => {
    const p1 = getOrCreateProvider('org1', 'deepseek', testConfig);
    const p2 = getOrCreateProvider('org1', 'qwen', testConfig);
    expect(p1).not.toBe(p2);
  });

  it('should remove cached provider', () => {
    getOrCreateProvider('org1', 'deepseek', testConfig);
    expect(getRegistrySize()).toBe(1);
    removeProvider('org1', 'deepseek');
    expect(getRegistrySize()).toBe(0);
  });

  it('should clear all cached providers', () => {
    getOrCreateProvider('org1', 'deepseek', testConfig);
    getOrCreateProvider('org2', 'qwen', testConfig);
    expect(getRegistrySize()).toBe(2);
    clearRegistry();
    expect(getRegistrySize()).toBe(0);
  });
});
