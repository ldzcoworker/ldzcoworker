// =============================================================================
// Model Metadata & Cost Estimation Tests
// =============================================================================

import { describe, it, expect } from 'vitest';
import {
  getModelMetadata,
  listModelsForProvider,
  estimateCost,
  supportsToolCalling,
  getContextWindow,
} from './model-metadata.service.js';

describe('Model Metadata Service', () => {
  describe('getModelMetadata', () => {
    it('should return metadata for known DeepSeek model', () => {
      const meta = getModelMetadata('deepseek', 'deepseek-chat');
      expect(meta).toBeDefined();
      expect(meta!.displayName).toBe('DeepSeek Chat (V3)');
      expect(meta!.supportsTools).toBe(true);
      expect(meta!.supportsStreaming).toBe(true);
    });

    it('should return metadata for known Qwen model', () => {
      const meta = getModelMetadata('qwen', 'qwen-max');
      expect(meta).toBeDefined();
      expect(meta!.providerType).toBe('qwen');
    });

    it('should return metadata for known OpenAI model', () => {
      const meta = getModelMetadata('openai', 'gpt-4o');
      expect(meta).toBeDefined();
      expect(meta!.contextWindow).toBe(128000);
    });

    it('should return undefined for unknown model', () => {
      const meta = getModelMetadata('deepseek', 'nonexistent-model');
      expect(meta).toBeUndefined();
    });
  });

  describe('listModelsForProvider', () => {
    it('should list all DeepSeek models', () => {
      const models = listModelsForProvider('deepseek');
      expect(models.length).toBeGreaterThanOrEqual(2);
      expect(models.every((m) => m.providerType === 'deepseek')).toBe(true);
    });

    it('should list all Qwen models', () => {
      const models = listModelsForProvider('qwen');
      expect(models.length).toBeGreaterThanOrEqual(3);
    });

    it('should list all OpenAI models', () => {
      const models = listModelsForProvider('openai');
      expect(models.length).toBeGreaterThanOrEqual(2);
    });

    it('should return empty for openai-compatible (no predefined models)', () => {
      const models = listModelsForProvider('openai-compatible');
      expect(models).toEqual([]);
    });
  });

  describe('estimateCost', () => {
    it('should calculate cost for known model with pricing', () => {
      const cost = estimateCost('deepseek', 'deepseek-chat', 1000, 500);
      expect(cost).toBeDefined();
      // 1000 input tokens * $0.27/1M + 500 output tokens * $1.10/1M
      const expected = (1000 / 1_000_000) * 0.27 + (500 / 1_000_000) * 1.10;
      expect(cost).toBeCloseTo(expected, 8);
    });

    it('should return undefined for unknown model (never fabricate costs)', () => {
      const cost = estimateCost('deepseek', 'unknown-model', 1000, 500);
      expect(cost).toBeUndefined();
    });

    it('should return very small cost for small token counts', () => {
      const cost = estimateCost('openai', 'gpt-4o-mini', 100, 50);
      expect(cost).toBeDefined();
      expect(cost).toBeLessThan(0.001);
    });

    it('should handle zero tokens', () => {
      const cost = estimateCost('deepseek', 'deepseek-chat', 0, 0);
      expect(cost).toBe(0);
    });
  });

  describe('supportsToolCalling', () => {
    it('should return true for models that support tools', () => {
      expect(supportsToolCalling('deepseek', 'deepseek-chat')).toBe(true);
      expect(supportsToolCalling('openai', 'gpt-4o')).toBe(true);
    });

    it('should return false for models that do not support tools', () => {
      expect(supportsToolCalling('deepseek', 'deepseek-reasoner')).toBe(false);
    });

    it('should return false for unknown models', () => {
      expect(supportsToolCalling('deepseek', 'unknown')).toBe(false);
    });
  });

  describe('getContextWindow', () => {
    it('should return correct context window for known model', () => {
      expect(getContextWindow('deepseek', 'deepseek-chat')).toBe(64000);
      expect(getContextWindow('openai', 'gpt-4o')).toBe(128000);
    });

    it('should return conservative default for unknown model', () => {
      expect(getContextWindow('deepseek', 'unknown')).toBe(4096);
    });
  });
});
