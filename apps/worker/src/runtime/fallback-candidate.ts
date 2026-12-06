import {
  createProvider,
  ProviderAdmissionAttempt,
  type CircuitBreaker, type AdmissionEvent,
  passiveAttempt,
  type PassiveProviderRecorder,
  FallbackAdmissionError,
  estimateMessagesTokens,
  estimateTokens,
  resolveModelSelection,
  type ChatCompletionRequest,
} from '@ai-coworker/agent-runtime';
import { decryptApiKey, ModelProfileModel, LLMProviderConfigModel } from '@ai-coworker/database';
import type { LLMProviderType } from '@ai-coworker/shared';

import { bindProviderSnapshot } from './provider-config-binding.js';

export async function resolveFallbackCandidate(
  organizationId: string,
  target: { providerType: LLMProviderType; modelId: string },
  request: ChatCompletionRequest,
  recorder?: PassiveProviderRecorder,
  enforcing?: {store: CircuitBreaker; sink: (event: AdmissionEvent) => void}
) {
  const { providerType, modelId } = target;
  const profile = await ModelProfileModel.findOne(target)
    .lean()
    .exec()
    .catch(() => {
      throw new Error('MODEL_STORAGE_UNAVAILABLE');
    });
  // Read raw persisted metadata before the display catalog supplies its defaults.
  if (
    profile &&
    (profile.status !== 'available' ||
      !profile.modalities?.input?.includes('text') ||
      !profile.modalities?.output?.includes('text') ||
      profile.pricing?.currency !== 'USD')
  )
    throw new FallbackAdmissionError('CANDIDATE_METADATA_UNVERIFIED');
  const match = resolveModelSelection({ ...target, registry: profile ? [profile] : [] });
  if (!match.ok) throw new FallbackAdmissionError(match.reason);
  const model = match.model;
  const prompt =
    estimateMessagesTokens(request.messages) +
    (request.tools?.length ? estimateTokens(JSON.stringify(request.tools)) : 0);
  const output = request.maxTokens;
  if (
    request.model !== modelId ||
    request.stream ||
    'response_format' in request ||
    'responseFormat' in request ||
    request.messages.some((m) => m.content !== null && typeof m.content !== 'string') ||
    !model.modalities.input.includes('text') ||
    !model.modalities.output.includes('text') ||
    (request.tools?.length && model.capabilities.toolCalling !== true) ||
    !output ||
    !Number.isSafeInteger(output) ||
    output < 1 ||
    !Number.isSafeInteger(model.limits.contextWindow) ||
    !model.limits.contextWindow ||
    !Number.isSafeInteger(model.limits.maxOutputTokens) ||
    !model.limits.maxOutputTokens ||
    output > model.limits.maxOutputTokens ||
    prompt + output > model.limits.contextWindow
  )
    throw new FallbackAdmissionError('CANDIDATE_REQUEST_INCOMPATIBLE');
  const price = model.pricing;
  if (
    !price ||
    price.currency !== 'USD' ||
    typeof price.inputPer1M !== 'number' ||
    typeof price.outputPer1M !== 'number' ||
    !Number.isFinite(price.inputPer1M) ||
    !Number.isFinite(price.outputPer1M) ||
    price.inputPer1M < 0 ||
    price.outputPer1M < 0
  )
    throw new FallbackAdmissionError('CANDIDATE_PRICING_UNAVAILABLE');
  const inPrice = price.inputPer1M,
    outPrice = price.outputPer1M;
  const configs = await (async () => {
    try {
      return await LLMProviderConfigModel.find({ organizationId, providerType, isActive: true })
        .select('organizationId providerType baseUrl +apiKeyEncrypted +configRevision')
        .limit(2)
        .lean();
    } catch {
      throw new Error('CREDENTIAL_STORAGE_UNAVAILABLE');
    }
  })();
  if (configs.length !== 1)
    throw new FallbackAdmissionError(
      configs.length ? 'AMBIGUOUS_CREDENTIAL' : 'MISSING_CREDENTIAL'
    );
  const cfg = configs[0]!;
  try {
    if (cfg.baseUrl !== undefined || providerType === 'openai-compatible') {
      const url = new URL(cfg.baseUrl ?? '');
      if (
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'))
      )
        throw new Error();
    }
    const apiKey = decryptApiKey(cfg.apiKeyEncrypted);
    if (!apiKey.trim()) throw new Error();
    const binding = bindProviderSnapshot(cfg, modelId);
    const observation = recorder && passiveAttempt(recorder,binding);
    const enforcement = enforcing && new ProviderAdmissionAttempt(enforcing.store,binding,enforcing.sink);
    const transport = enforcement ? {
      entered: () => enforcement.entered(), capture: enforcement.capture.bind(enforcement),
      settled: () => enforcement.settled(), end: () => {},
    } : observation;
    const adapter = createProvider(providerType, {
      apiKey,
      ...(cfg.baseUrl && { baseUrl: cfg.baseUrl }),
      defaultModel: modelId,
      ...(transport && {passiveAttempt:transport}),
      maxRetries: 0,
      refuseRedirects: true,
    });
    return {
      target,
      binding,
      ...(enforcement && {enforcement}),
      ...(observation && {observation}),
      estimateCost: (i: number, o: number) => (i * inPrice + o * outPrice) / 1e6,
      invoke: (r: ChatCompletionRequest) => adapter.chatCompletion({ ...r, model: modelId }),
    };
  } catch {
    throw new FallbackAdmissionError('INVALID_PROVIDER_CONFIGURATION');
  }
}
