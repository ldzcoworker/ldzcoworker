import type { ChatCompletionResponse, CompletionUsage } from '../interfaces/llm-response.interface.js';
import type { ChatCompletionRequest } from '../interfaces/llm-message.interface.js';
import { FallbackAdmissionError, type ProviderFrontier } from './provider-frontier.js';
import type { LLMProviderType } from '@ai-coworker/shared';
import { ProviderError, ProviderRateLimitError } from '../errors/provider.errors.js';
import type { BudgetReservation } from './budget.js';
import { BudgetExhaustedError, BudgetRejectedError, ExecutionFenceLostError } from './errors.js';
import { classifyRetryDecision } from './retry-policy.js';
import { decideDurableAttempt, type AttemptLedgerPort, type AttemptLedgerScope,
  type AttemptLedgerTransition, type DurableAttemptState } from './durable-attempt-decision.js';

/** Part of the v1 protocol pinned at task creation. Restarts use the same ceiling. */
export const LEDGER_V1_ATTEMPTS = 3;

function confirmed(transition: AttemptLedgerTransition, state: DurableAttemptState): boolean {
  return transition.ok === true && transition.state === state &&
    (transition.reason === undefined || transition.reason === 'OK');
}

type Enforcement = import('./provider-admission.js').ProviderAdmissionAttempt;
type ObservedSelection = { enforcement?: Enforcement; providerType:string; modelId:string; nextOrdinal:number; observation?: import('./passive-provider-observer.js').PassiveAttempt };

export interface ProviderLedgerProtocol {
  fallback?: {
    read(scope: AttemptLedgerScope): Promise<ProviderFrontier>;
    resolve(org:string,target:{providerType:LLMProviderType;modelId:string},request:ChatCompletionRequest):Promise<{
      enforcement?: Enforcement;
      observation?: ObservedSelection['observation'];
      binding?: import('@ai-coworker/shared').ProviderConfigBinding;
      estimateCost:(input:number,output:number)=>number;
      invoke:(request:ChatCompletionRequest)=>Promise<ChatCompletionResponse>;
    }>;
  };
  ledger: AttemptLedgerPort;
  sideEffects(scope: AttemptLedgerScope, retry: boolean): Promise<{
    sideEffectStarted: boolean; sideEffectUncertain: boolean;
  }>;
}

// Storage exceptions can have HTTP-like status codes. Never pass one to the provider retry classifier.
async function storage<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (cause) {
    if (cause instanceof FallbackAdmissionError || cause instanceof ExecutionFenceLostError || cause instanceof BudgetExhaustedError ||
        cause instanceof BudgetRejectedError) throw cause;
    throw new Error('LEDGER_STORAGE_UNRESOLVED', { cause });
  }
}

interface DurableProviderAttemptInput {
  protocol: ProviderLedgerProtocol; scope: AttemptLedgerScope; providerType: string; model: string;
  select?(scope:AttemptLedgerScope):Promise<ObservedSelection>;
  observationCancelled?():boolean;
  preflight(): Promise<void>; checkOwner(): Promise<void>;
  reserve(): Promise<BudgetReservation>; release(reservation: BudgetReservation): Promise<boolean>;
  invoke(): Promise<ChatCompletionResponse>;
  usage(response: ChatCompletionResponse): CompletionUsage | undefined;
  settle(reservation: BudgetReservation, usage?: CompletionUsage): Promise<number>;
}

async function selectSingleProvider(input: DurableProviderAttemptInput) {
  const { scope, protocol: { ledger } } = input;
  const reconcile = ledger.reconcileFromBudget?.bind(ledger);
  if (!reconcile) throw new Error('LEDGER_RECONCILIATION_UNAVAILABLE');
  const history = await storage(() => ledger.history(scope));
  const last = history.history.at(-1);
  if (history.history.some(row => row.executionGeneration > scope.executionGeneration ||
      row.providerType !== input.providerType || row.modelId !== input.model)) throw new Error('LEDGER_SCOPE_CHANGED');
  const prior = last?.dispatchState === 'settled' && last.outcome === 'retryable_failure'
    ? await storage(() => reconcile({ attemptId: last.attemptId, scope: { ...scope, executionGeneration: last.executionGeneration } }))
    : null;
  const effects = await storage(() => input.protocol.sideEffects(scope, Boolean(last)));
  const decision = decideDurableAttempt({ ...history, ...effects, maxPhysicalAttempts: LEDGER_V1_ATTEMPTS,
    ownershipValid: true, cancelled: false, deadlineExpired: false, budgetSettlement: prior?.ok ? prior.evidence : null });
  if (decision.action !== 'START_FIRST' && decision.action !== 'CONTINUE_RETRY') throw new Error(decision.reason);
  return {providerType:input.providerType,modelId:input.model,nextOrdinal:decision.nextOrdinal};
}

export async function runDurableProviderAttempt(input: DurableProviderAttemptInput) {
  const {scope, protocol:{ledger}}=input;
  const reconcile=ledger.reconcileFromBudget?.bind(ledger);
  if (!reconcile) throw new Error('LEDGER_RECONCILIATION_UNAVAILABLE');
  await input.preflight();
  const select = input.select;
  const decision: ObservedSelection = select ? await storage(() => select(scope)) : await selectSingleProvider(input);
  const preflight = async () => {
    if (select) {
      const effects = await storage(() => input.protocol.sideEffects(scope, decision.nextOrdinal > 1));
      if (effects.sideEffectStarted || effects.sideEffectUncertain) throw new Error('TOOL_EFFECTS_UNSAFE');
    }
    await input.preflight();
  };
  await preflight();
  const enforcement = decision.enforcement;
  enforcement?.admit();
  try {
    const reservation = await storage(input.reserve);
    // An unacknowledged insert may have committed. Leave its lease and provenance for recovery.
    const releaseUnused = async () => {
      await input.checkOwner();
      if (!(await storage(() => input.release(reservation)))) throw new Error('LEDGER_UNUSED_RELEASE_UNRESOLVED');
    };
    const intent = await storage(async () => {
      try {
        return await ledger.beginAttempt({ ...scope, attemptOrdinal: decision.nextOrdinal,
          providerType: decision.providerType, modelId: decision.modelId, budgetReservationId: reservation.leaseId });
      } catch (error) {
        if (ledger.intentWriteNotSubmitted?.(error)) await releaseUnused();
        throw error;
      }
    });
    if (intent.created !== true || intent.state !== 'intent' || !intent.attemptId) throw new Error('LEDGER_INTENT_NOT_CREATED');
    const target = { attemptId: intent.attemptId, scope };
    try {
      await preflight();
    } catch (error) {
      // No dispatch CAS was submitted by this caller. Only a still-authorized owner can release.
      await releaseUnused();
      throw error;
    }
    const dispatch = await storage(() => ledger.markDispatched(target));
    if (!confirmed(dispatch, 'dispatched')) throw new Error('LEDGER_DISPATCH_UNRESOLVED');
    // Neither the Task read nor the dispatch CAS is atomic with the remote HTTP send.
    await preflight();
    let response: ChatCompletionResponse | undefined;
    let failure: unknown;
    try { response = await input.invoke(); }
    catch (error) {
      if (error instanceof ExecutionFenceLostError) { decision.observation?.end('ownership'); throw error; }
      failure = error;
    }
    const usage = response ? input.usage(response)
      : failure instanceof ProviderRateLimitError ? failure.reportedUsage : undefined;
    try {
      await input.checkOwner();
    } catch (error) {
      decision.observation?.end('ownership');
      throw error;
    }
    enforcement?.complete(!input.observationCancelled?.());
    decision.observation?.end(input.observationCancelled?.() ? 'control' : undefined);
    const version = await storage(() => input.settle(reservation, usage));
    const accounting = await storage(() => reconcile(target));
    if (!accounting.ok || accounting.state !== 'dispatched' ||
        accounting.evidence.leaseId !== reservation.leaseId || accounting.evidence.attemptId !== intent.attemptId ||
        accounting.evidence.disposition !== (usage ? 'actual' : 'conservative')) throw new Error('LEDGER_SETTLEMENT_UNVERIFIED');
    await input.checkOwner();
    const classification = classifyRetryDecision(failure);
    const outcome = response ? 'success' : failure instanceof ProviderRateLimitError ? 'retryable_failure'
      : failure instanceof ProviderError && classification.decision === 'permanent' &&
        failure.statusCode !== undefined ? 'permanent_failure' : undefined;
    if (!outcome) {
      const uncertain = await storage(() => ledger.markUncertainAttempt({ ...target, errorCode: 'PROVIDER_OUTCOME_UNKNOWN' }));
      if (!confirmed(uncertain, 'uncertain')) throw new Error('LEDGER_FINALIZATION_UNRESOLVED');
      throw new Error('PROVIDER_OUTCOME_UNKNOWN');
    }
    const final = await storage(() => ledger.settleAttempt({ ...target, outcome,
      ...(usage ? { usage: { tokensIn: usage.inputTokens, tokensOut: usage.outputTokens } } : {}) }));
    if (!confirmed(final, 'settled')) throw new Error('LEDGER_FINALIZATION_UNRESOLVED');
    if (!response) {
      if (outcome === 'retryable_failure' && !usage) throw new Error('LEDGER_ACTUAL_USAGE_REQUIRED');
      if (select) {
        // The provider body may contain sensitive data. Preserve only retry classification and delay.
        if (failure instanceof ProviderRateLimitError)
          throw new ProviderRateLimitError(decision.providerType, 'PROVIDER_RATE_LIMITED', failure.retryAfterMs);
        throw new Error('PROVIDER_PERMANENT_REJECTION');
      }
      throw failure;
    }
    return { response, budgetVersion: version };
  } finally {
    enforcement?.complete(false);
  }
}
