import { describe, it, expect } from 'vitest';
import {
  mergeCatalog,
  normalizeRegistryModel,
  resolveModelSelection,
  staticCatalog,
  type RegistryModelRecord,
} from './model-catalog.service.js';

const registryEntry = (overrides: Partial<RegistryModelRecord> = {}): RegistryModelRecord => ({
  providerType: 'deepseek',
  modelId: 'deepseek-chat',
  displayName: 'Registry DeepSeek Chat',
  capabilities: { toolCalling: true, streaming: true },
  limits: { contextWindow: 32000 },
  status: 'available',
  registryRevision: 3,
  ...overrides,
});

describe('model catalog — static fallback', () => {
  it('serves the built-in catalog when the registry is empty', () => {
    const result = mergeCatalog({ registry: [] });
    expect(result.source).toBe('static');
    expect(result.models.length).toBeGreaterThan(0);
    expect(result.models.every((model) => model.source === 'static')).toBe(true);
    const chat = result.models.find(
      (model) => model.providerType === 'deepseek' && model.modelId === 'deepseek-chat'
    );
    expect(chat?.capabilities.toolCalling).toBe(true);
    expect(chat?.limits.contextWindow).toBe(64000);
  });

  it('keeps the catalog usable for a partial registry (registry wins, static fills the rest)', () => {
    const result = mergeCatalog({ registry: [registryEntry()] });
    expect(result.source).toBe('mixed');
    expect(result.revision).toBe(3);
    const overridden = result.models.filter(
      (model) => model.providerType === 'deepseek' && model.modelId === 'deepseek-chat'
    );
    // Exactly one entry per identity: the registry entry replaced the static one.
    expect(overridden).toHaveLength(1);
    expect(overridden[0]!.source).toBe('registry');
    expect(overridden[0]!.displayName).toBe('Registry DeepSeek Chat');
    // Other models still come from the static fallback.
    expect(
      result.models.some((model) => model.modelId === 'deepseek-reasoner' && model.source === 'static')
    ).toBe(true);
  });

  it('never back-fills unknown registry metadata from the static entry', () => {
    const result = mergeCatalog({
      registry: [
        registryEntry({
          capabilities: { toolCalling: true },
          limits: {},
          pricing: { source: 'unknown' },
        }),
      ],
    });
    const model = result.models.find((m) => m.source === 'registry')!;
    expect(model.capabilities.streaming).toBeNull();
    expect(model.capabilities.structuredOutput).toBeNull();
    expect(model.limits.contextWindow).toBeNull();
    expect(model.limits.maxOutputTokens).toBeNull();
    expect(model.pricing?.inputPer1M).toBeNull();
    expect(model.pricing?.source).toBe('unknown');
  });

  it('normalizes registry records deterministically', () => {
    const normalized = normalizeRegistryModel(
      registryEntry({ modelId: '  deepseek-chat  ', displayName: '  DeepSeek Chat  ' })
    );
    expect(normalized.modelId).toBe('deepseek-chat');
    expect(normalized.displayName).toBe('DeepSeek Chat');
    expect(normalized.modalities).toEqual({ input: ['text'], output: ['text'] });
    expect(normalized.registryRevision).toBe(3);
  });

  it('filters by capability and provider, and hides deprecated entries by default', () => {
    const registry: RegistryModelRecord[] = [
      registryEntry(),
      registryEntry({
        modelId: 'legacy-model',
        displayName: 'Legacy',
        status: 'deprecated',
      }),
    ];
    const available = mergeCatalog({ registry });
    expect(available.models.some((model) => model.modelId === 'legacy-model')).toBe(false);

    const withDeprecated = mergeCatalog({ registry, includeDeprecated: true });
    expect(withDeprecated.models.some((model) => model.modelId === 'legacy-model')).toBe(true);

    const tools = mergeCatalog({ registry, capability: 'toolCalling' });
    expect(tools.models.every((model) => model.capabilities.toolCalling === true)).toBe(true);

    const qwen = mergeCatalog({ registry, providerType: 'qwen' });
    expect(qwen.models.every((model) => model.providerType === 'qwen')).toBe(true);
  });

  it('static catalog entries are stable and contain no credentials', () => {
    const models = staticCatalog();
    expect(models.length).toBeGreaterThanOrEqual(7);
    const serialized = JSON.stringify(models);
    expect(serialized).not.toMatch(/apiKey|secret|sk-/);
  });
});

describe('model catalog — explicit selection', () => {
  it('refuses an unsupported provider and an unsupported model', () => {
    expect(
      resolveModelSelection({ providerType: 'not-a-provider', modelId: 'x', registry: [] })
    ).toEqual({ ok: false, reason: 'UNSUPPORTED_PROVIDER' });
    expect(
      resolveModelSelection({ providerType: 'deepseek', modelId: 'does-not-exist', registry: [] })
    ).toEqual({ ok: false, reason: 'UNSUPPORTED_MODEL' });
  });

  it('never substitutes a different model', () => {
    const result = resolveModelSelection({
      providerType: 'deepseek',
      modelId: 'deepseek-reasoner',
      registry: [],
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.model.modelId).toBe('deepseek-reasoner');
  });

  it('refuses disabled models and deprecated ones unless explicitly allowed', () => {
    const registry = [
      registryEntry({ modelId: 'off', status: 'disabled' }),
      registryEntry({ modelId: 'old', status: 'deprecated' }),
    ];
    expect(
      resolveModelSelection({ providerType: 'deepseek', modelId: 'off', registry })
    ).toEqual({ ok: false, reason: 'MODEL_DISABLED' });
    expect(
      resolveModelSelection({ providerType: 'deepseek', modelId: 'old', registry })
    ).toEqual({ ok: false, reason: 'MODEL_DEPRECATED' });
    expect(
      resolveModelSelection({ providerType: 'deepseek', modelId: 'old', registry, allowDeprecated: true }).ok
    ).toBe(true);
  });
});
