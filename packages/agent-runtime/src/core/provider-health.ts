import type { LLMProviderType } from '@ai-coworker/shared';

export interface ProviderSubject {
  readonly organizationId: string;
  readonly providerType: LLMProviderType;
  readonly providerConfigId: string;
  readonly configRevision: string;
  readonly modelId: string;
}

const providers: readonly LLMProviderType[] = ['deepseek', 'qwen', 'openai', 'openai-compatible'];
export function subjectKey(subject: ProviderSubject): string | undefined {
  if (!subject || !providers.includes(subject.providerType)) return undefined;
  const fields = [
    subject.organizationId,
    subject.providerType,
    subject.providerConfigId,
    subject.configRevision,
    subject.modelId,
  ];
  // Trusted opaque identifiers only; no whitespace, URLs or arbitrary display text.
  if (
    !fields.every(
      (value) =>
        typeof value === 'string' &&
        value.length <= 128 &&
        /^[A-Za-z0-9_.:|/-]+$/.test(value) &&
        !value.includes('://')
    )
  )
    return undefined;
  return JSON.stringify(fields);
}

const localReasons = [
  'invalid_request',
  'model_storage',
  'budget',
  'ceiling',
  'tool_restriction',
  'admission_open',
  'cancelled',
  'shutdown',
  'deadline',
  'ownership',
] as const;
const configReasons = [
  'unsupported_model',
  'invalid_config',
  'missing_credential',
  'decrypt',
] as const;
const transportReasons = ['refused', 'timeout', 'response_loss'] as const;
export type HealthEvidence =
  | {
      source: 'response';
      result: 'parsed_success' | 'malformed' | 'unsupported_model' | 'invalid_request';
    }
  | { source: 'http'; status: number }
  | { source: 'transport'; reason: (typeof transportReasons)[number] }
  | { source: 'local'; reason: (typeof localReasons)[number] | (typeof configReasons)[number] }
  | { source: 'unknown' };

type Reason =
  | (typeof localReasons)[number]
  | (typeof configReasons)[number]
  | (typeof transportReasons)[number]
  | 'parsed_success'
  | 'malformed'
  | 'rate_limit'
  | 'service_error'
  | 'auth'
  | 'unknown';
export interface HealthObservation {
  kind: 'success' | 'service_failure' | 'configuration' | 'local' | 'unknown';
  reason: Reason;
}

// Source tags attest provenance at the caller. An exception name or status property alone is insufficient.
export function classifyHealth(evidence: HealthEvidence): HealthObservation {
  if (evidence?.source === 'response') {
    switch (evidence.result) {
      case 'parsed_success':
        return { kind: 'success', reason: evidence.result };
      case 'malformed':
        return { kind: 'service_failure', reason: evidence.result };
      case 'unsupported_model':
        return { kind: 'configuration', reason: evidence.result };
      case 'invalid_request':
        return { kind: 'local', reason: evidence.result };
    }
  }
  if (evidence?.source === 'http') {
    switch (evidence.status) {
      case 429:
        return { kind: 'service_failure', reason: 'rate_limit' };
      case 500:
      case 502:
      case 503:
      case 504:
        return { kind: 'service_failure', reason: 'service_error' };
      case 401:
      case 403:
        return { kind: 'configuration', reason: 'auth' };
      case 400:
        return { kind: 'local', reason: 'invalid_request' };
    }
  }
  if (evidence?.source === 'transport' && transportReasons.some((r) => r === evidence.reason))
    return { kind: 'service_failure', reason: evidence.reason };
  if (evidence?.source === 'local') {
    if (configReasons.some((r) => r === evidence.reason))
      return { kind: 'configuration', reason: evidence.reason };
    if (localReasons.some((r) => r === evidence.reason))
      return { kind: 'local', reason: evidence.reason };
  }
  return { kind: 'unknown', reason: 'unknown' };
}
