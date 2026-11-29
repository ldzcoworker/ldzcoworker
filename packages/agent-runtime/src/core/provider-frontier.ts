import type { LLMProviderType } from '@ai-coworker/shared';
import { decideFallback, type FallbackDecisionInput } from './fallback-decision.js';

type TurnEvidence = Pick<FallbackDecisionInput, 'history' | 'accounting'>;
export interface ProviderFrontier
  extends TurnEvidence, Pick<FallbackDecisionInput, 'historyComplete' | 'pinned'> {
  chain: { providerType: LLMProviderType; modelId: string }[];
  committed: (TurnEvidence & { logicalTurnId: string })[];
}

export class FallbackAdmissionError extends Error {}

/** Authenticate the ordered history before looking up current credentials. A proposal never authorizes a POST. */
export function inspectPinnedFrontier(
  frontier: ProviderFrontier,
  scope: FallbackDecisionInput['scope'],
  effects = { sideEffectStarted: false, sideEffectUncertain: false }
) {
  const structural = {
    ...frontier,
    scope,
    ownershipValid: true,
    cancelled: false,
    deadlineExpired: false,
    budgetAdmitted: true,
    sideEffectStarted: false,
    sideEffectUncertain: false,
    eligible: frontier.chain.map((target) => ({ ...target, organizationId: scope.organizationId })),
  };
  for (const turn of frontier.committed) {
    const prior = decideFallback({
      ...structural,
      ...turn,
      scope: { ...scope, logicalTurnId: turn.logicalTurnId },
    });
    if (prior.action !== 'STOP' || prior.reason !== 'CHECKPOINT_AUTHORITY_REQUIRED')
      return { action: 'STOP', reason: 'INVALID_COMMITTED_FALLBACK_HISTORY' } as const;
  }
  return decideFallback({ ...structural, ...effects });
}
