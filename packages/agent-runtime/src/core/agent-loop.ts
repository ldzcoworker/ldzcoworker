// =============================================================================
// Agent Loop — Native Reasoning Loop
// =============================================================================
// Owns the model/tool iteration. All limits are enforced here, never by the LLM.
//
// P29-3g.1: turns and provider calls are additionally enforced against the
// durable ExecutionBudget. Every provider call must acquire a durable
// reservation first; usage is settled afterwards, and a settlement that is
// rejected (stale generation / lost lease) can never be reported as success.
// The in-memory counters below stay as a fast local guard and as the source of
// step numbering — they are no longer authoritative across attempts.

import type { ChatCompletionRequest, LLMMessage, ToolDefinition } from '../interfaces/llm-message.interface.js';
import { FallbackAdmissionError, inspectPinnedFrontier } from './provider-frontier.js';
import { decideFallback } from './fallback-decision.js';
import type { ILLMProvider } from '../interfaces/llm-provider.interface.js';
import type { CompletionUsage } from '../interfaces/llm-response.interface.js';
import { deriveLogicalTurnId, type AttemptLedgerScope } from './durable-attempt-decision.js';
import { LEDGER_V1_ATTEMPTS, runDurableProviderAttempt, type ProviderLedgerProtocol } from './durable-provider-turn.js';
import type { IToolExecutor } from './tool-executor.interface.js';
import {
  BudgetExhaustedError,
  BudgetRejectedError,
  CancelledError,
  DeadlineExceededError,
  ExecutionFenceLostError,
  LimitReachedError,
  type CancellationReason,
} from './errors.js';
import type { RuntimeEventEmitter, RuntimeEventType } from './runtime-events.js';
import { estimateMessagesTokens, estimateTokens } from './context-builder.js';
import {
  RetryDeadlineError,
  RetryExhaustedError,
  withRetryDeadline,
} from './retry-policy.js';
import {
  budgetFailureToError,
  isBudgetExhaustionReason,
  microUsd,
  newLeaseId,
  settlementFailureToError,
  ZERO_BUDGET_DIMENSIONS,
  BUDGET_DIMENSIONS,
  type BudgetDimensions,
  type BudgetExhaustionReason,
  type BudgetReservation,
  type BudgetState,
  type RuntimeBudgetPort,
} from './budget.js';

/**
 * Execution limits enforced by the runtime.
 */
export interface ExecutionLimits {
  maxSteps: number;
  maxToolCalls: number;
  timeoutSeconds: number;
  maxTokens?: number;
  maxCostUsd?: number;
}

export interface AgentLoopConfig {
  provider?: ILLMProvider;
  model: string;
  temperature?: number;
  maxOutputTokens?: number;
  tools?: ToolDefinition[];
  allowedTools: string[];
  limits: ExecutionLimits;
  executor: IToolExecutor;
  /**
   * Durable budget. Required: an execution that cannot prove a reservation must
   * not reach the provider or a tool.
   */
  budget: RuntimeBudgetPort;
  /** Runtime-verified identities; required for tool authorization. */
  runtimeContext: {
    taskId: string;
    sessionId: string;
    organizationId: string;
    employeeId: string;
    executionGeneration?: number;
  };
  /** Cost estimator: (inputTokens, outputTokens) => usd | undefined */
  estimateCost?: (inputTokens: number, outputTokens: number) => number | undefined;
  /**
   * Durable ABSOLUTE execution deadline (epoch ms). Established once and never
   * extended by a retry, a new worker or a checkpoint restore. Every turn,
   * provider attempt, retry sleep and tool call is bounded by it.
   */
  deadlineAt?: number;
  /**
   * One authoritative retry policy for physical provider attempts. Each attempt
   * is reserved and settled separately, so retries cannot bypass budget
   * accounting.
   */
  /**
   * Authoritative ownership probe (P29-5.2B.2). Called immediately before every
   * physical provider dispatch, including retries. Returning  alse fails closed:
   * no request is dispatched. The manager supplies this from the existing fence.
   *
   * Residual race: the probe and the HTTP request are not atomic, so a worker can
   * still dispatch after losing ownership. Exactly-once remote execution is never
   * claimed; settlement and checkpoint commits remain fenced.
   */
  verifyOwnership?: () => Promise<boolean>;
  /**
   * Supplying the storage port alone never opts a task into durable dispatch.
   */
  attemptLedger?: import('./durable-attempt-decision.js').AttemptLedgerPort;
  durableTurn?: {
    fallback?: NonNullable<ProviderLedgerProtocol['fallback']>;
    providerType: string; committedStep: number;
    sideEffects: ProviderLedgerProtocol['sideEffects'];
    checkCancellation(): Promise<void>;
  };
  providerRetry?: {
    maxAttempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    jitterRatio?: number;
  };
  signal?: AbortSignal;
  events?: {
    emitter: RuntimeEventEmitter;
    context: { emit: (type: any, data?: Record<string, unknown>, stepNumber?: number) => void };
  };
  /** Called after each completed step (for persistence). */
  onStep?: (step: AgentLoopStepRecord) => Promise<void> | void;
  /** Called whenever the message history changes (for persistence). */
  onMessage?: (message: LLMMessage) => Promise<void> | void;
}

export interface AgentLoopStepRecord {
  stepNumber: number;
  stepType: 'llm' | 'tool';
  status: 'completed' | 'failed';
  input?: Record<string, unknown>;
  output?: Record<string, unknown>;
  error?: string;
  startedAt: Date;
  completedAt: Date;
}

/** Why a durable budget stopped the execution. */
export interface AgentLoopBudgetStop {
  reason: BudgetExhaustionReason | BudgetRejectedError['code'];
  classification: 'exhausted' | 'unavailable';
  dimension?: string;
  limit?: number;
  consumed?: number;
}

export interface AgentLoopResult {
  status: 'completed' | 'failed' | 'cancelled' | 'limit_reached' | 'suspended';
  output?: string;
  messages: LLMMessage[];
  stepsUsed: number;
  toolCallsUsed: number;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
  estimatedCostUsd?: number;
  error?: string;
  limitReached?: { type: LimitReachedError['limitType']; value: number };
  /** Present when the durable budget stopped the execution. */
  budgetStop?: AgentLoopBudgetStop;
  /**
   * True when at least one provider response carried no trustworthy usage
   * metadata; the durable budget charged the reservation conservatively.
   */
  usageUnknown?: boolean;
  /**
   * True when this worker lost execution ownership. Nothing may be committed:
   * the caller must treat the attempt as fenced out, not as a failure it owns.
   */
  fenceLost?: boolean;
  /** Durable budget document version after the last settlement. */
  budgetVersion?: number;
  /** Why the execution was cancelled (only when status === 'cancelled'). */
  cancelReason?: CancellationReason;
  /** Number of physical provider attempts performed by the last turn. */
  providerAttempts?: number;
  /** Present when status === 'suspended'. */
  approval?: {
    approvalId: string;
    toolName: string;
    toolCallId: string;
    arguments: Record<string, unknown>;
  };
}

const DEFAULT_MAX_STEPS = 20;
const DEFAULT_MAX_TOOL_CALLS = 40;
const DEFAULT_TIMEOUT_SECONDS = 300;
const DEFAULT_OUTPUT_TOKEN_ESTIMATE = 1024;
/** A provider lease must outlive the request it protects. */
const PROVIDER_LEASE_MARGIN_MS = 60_000;

/**
 * Validate limits. Throws on obviously invalid values so we fail fast
 * instead of starting a runaway execution.
 */
export function validateLimits(limits: Partial<ExecutionLimits>): ExecutionLimits {
  const maxSteps = limits.maxSteps ?? DEFAULT_MAX_STEPS;
  const maxToolCalls = limits.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  const timeoutSeconds = limits.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;

  if (!Number.isFinite(maxSteps) || maxSteps < 1 || maxSteps > 100) {
    throw new Error(`Invalid maxSteps: ${maxSteps} (expected 1..100)`);
  }
  if (!Number.isFinite(maxToolCalls) || maxToolCalls < 0 || maxToolCalls > 200) {
    throw new Error(`Invalid maxToolCalls: ${maxToolCalls} (expected 0..200)`);
  }
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 10 || timeoutSeconds > 3600) {
    throw new Error(`Invalid timeoutSeconds: ${timeoutSeconds} (expected 10..3600)`);
  }
  if (limits.maxTokens !== undefined && (!Number.isFinite(limits.maxTokens) || limits.maxTokens < 100)) {
    throw new Error(`Invalid maxTokens: ${limits.maxTokens}`);
  }
  if (limits.maxCostUsd !== undefined && (!Number.isFinite(limits.maxCostUsd) || limits.maxCostUsd <= 0)) {
    throw new Error(`Invalid maxCostUsd: ${limits.maxCostUsd}`);
  }

  return {
    maxSteps,
    maxToolCalls,
    timeoutSeconds,
    ...(limits.maxTokens !== undefined ? { maxTokens: limits.maxTokens } : {}),
    ...(limits.maxCostUsd !== undefined ? { maxCostUsd: limits.maxCostUsd } : {}),
  };
}

interface ProviderUsageReading {
  known: boolean;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

/**
 * The Agent Loop. One instance should be used per execution.
 */
export class AgentLoop {
  private readonly cfg: AgentLoopConfig;
  private readonly limits: ExecutionLimits;
  private readonly startedAt: number;
  /** Cached token estimate for the tool descriptors sent on every request. */
  private toolDefinitionTokens?: number;

  constructor(config: AgentLoopConfig) {
    this.cfg = config;
    this.limits = validateLimits(config.limits);
    this.startedAt = Date.now();
  }

  /** Absolute deadline currently in force (durable deadline or attempt window). */
  private effectiveDeadlineAt(): number {
    const attemptDeadline = this.startedAt + this.limits.timeoutSeconds * 1000;
    const durable = this.cfg.deadlineAt;
    return durable === undefined ? attemptDeadline : Math.min(durable, attemptDeadline);
  }

  private remainingMs(): number {
    return this.effectiveDeadlineAt() - Date.now();
  }

  /** Cancellation is a first-class outcome; its reason is never flattened. */
  private cancellationReason(): CancellationReason {
    const raw = this.cfg.signal?.reason;
    if (typeof raw === 'string' && raw.length > 0) {
      switch (raw) {
        case 'USER_REQUESTED':
        case 'WORKER_SHUTDOWN':
        case 'DEADLINE_EXCEEDED':
        case 'OWNERSHIP_LOST':
        case 'PROVIDER_TIMEOUT':
        case 'TOOL_TIMEOUT':
        case 'SYSTEM':
          return raw;
        default:
          return 'SYSTEM';
      }
    }
    return 'USER_REQUESTED';
  }

  private checkCancelled(): void {
    if (!this.cfg.signal?.aborted) return;
    const reason = this.cancellationReason();
    if (reason === 'DEADLINE_EXCEEDED') {
      throw new DeadlineExceededError(this.effectiveDeadlineAt());
    }
    throw new CancelledError({ reason });
  }

  private checkTimeout(): void {
    const now = Date.now();
    const deadline = this.effectiveDeadlineAt();
    if (now <= deadline) return;
    if (this.cfg.deadlineAt !== undefined && this.cfg.deadlineAt <= deadline) {
      throw new DeadlineExceededError(this.cfg.deadlineAt, now);
    }
    throw new LimitReachedError(
      'timeout',
      this.limits.timeoutSeconds,
      Math.floor((now - this.startedAt) / 1000)
    );
  }

  /** Observability must never change execution or budget outcomes. */
  private emit(
    events: AgentLoopConfig['events'],
    type: RuntimeEventType,
    data?: Record<string, unknown>,
    stepNumber?: number
  ): void {
    if (!events) return;
    try {
      events.context.emit(type, data, stepNumber);
    } catch {
      // Ignored by design: a broken metrics/log pipeline is not an execution failure.
    }
  }

  private budgetScope() {
    const ctx = this.cfg.runtimeContext;
    return {
      taskId: ctx.taskId,
      organizationId: ctx.organizationId,
      executionGeneration: ctx.executionGeneration ?? 0,
      sessionId: ctx.sessionId,
    };
  }

  private estimateToolDefinitionTokens(): number {
    if (this.toolDefinitionTokens !== undefined) return this.toolDefinitionTokens;
    const tools = this.cfg.tools;
    this.toolDefinitionTokens =
      tools && tools.length > 0 ? estimateTokens(JSON.stringify(tools)) : 0;
    return this.toolDefinitionTokens;
  }

  /**
   * Reservation for one turn. `turns` and `providerCalls` are both reserved
   * because a turn is exactly one provider call and each dimension is enforced
   * independently by the durable budget.
   */
  private estimateTurn(history: LLMMessage[], price = this.cfg.estimateCost): Partial<BudgetDimensions> {
    const inputTokens = Math.max(1, estimateMessagesTokens(history) + this.estimateToolDefinitionTokens());
    const outputTokens = Math.max(1, this.cfg.maxOutputTokens ?? DEFAULT_OUTPUT_TOKEN_ESTIMATE);
    const costMicros = microUsd(price?.(inputTokens, outputTokens));
    return {
      turns: 1,
      providerCalls: 1,
      toolCalls: 0,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      ...(costMicros !== undefined ? { costMicros } : {}),
    };
  }

  /**
   * Read provider usage without ever inventing values.
   * An all-zero vector is indistinguishable from an omitted one for some
   * adapters, so it is treated as unknown rather than as free usage.
   */
  private readUsage(response: { usage?: CompletionUsage; usageUnknown?: boolean }): ProviderUsageReading {
    const usage = response.usage as Partial<CompletionUsage> | undefined;
    const unknown: ProviderUsageReading = {
      known: false,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    };
    if (response.usageUnknown === true || !usage) return unknown;
    const { inputTokens, outputTokens, totalTokens } = usage;
    const isNumber = (v: unknown): v is number =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0;
    if (!isNumber(inputTokens) || !isNumber(outputTokens) || !isNumber(totalTokens)) {
      return unknown;
    }
    if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0) return unknown;
    return {
      known: true,
      inputTokens,
      outputTokens,
      totalTokens,
    };
  }

  private providerLeaseTtlMs(): number {
    const remaining = Math.max(
      0,
      this.limits.timeoutSeconds * 1000 - (Date.now() - this.startedAt)
    );
    return remaining + PROVIDER_LEASE_MARGIN_MS;
  }

  /**
   * Reserve the durable turn budget. A refusal here is final: the provider is
   * not called.
   */
  private async reserveTurn(history: LLMMessage[], turnNumber: number, price = this.cfg.estimateCost): Promise<BudgetReservation> {
    const scope = this.budgetScope();
    const reserved = await this.cfg.budget.reserve({
      ...scope,
      leaseId: newLeaseId('turn', `${scope.sessionId}:${turnNumber}`),
      estimate: this.estimateTurn(history, price),
      ttlMs: this.providerLeaseTtlMs(),
    });
    if (!reserved.ok) throw budgetFailureToError(reserved);
    return reserved.reservation;
  }

  /**
   * Commit actual usage, or charge the reservation conservatively when usage is
   * unknown. A rejected settlement (stale generation / lost lease) throws, so the
   * outcome can never be reported as success.
   */
  private async settleTurn(
    reservation: BudgetReservation,
    actual?: Partial<BudgetDimensions>
  ): Promise<BudgetState> {
    const scope = this.budgetScope();
    const settled = await this.cfg.budget.settle({
      ...scope,
      leaseId: reservation.leaseId,
      ...(actual ? { actual } : { uncertain: true }),
    });
    if (!settled.ok) throw settlementFailureToError(settled.code);
    return settled.state;
  }

  /** Complete settlement vector for a provider call with known usage. */
  private actualTurnDimensions(
    usage: ProviderUsageReading,
    reservation: BudgetReservation,
    price = this.cfg.estimateCost
  ): Partial<BudgetDimensions> {
    const priced = microUsd(price?.(usage.inputTokens, usage.outputTokens));
    const costMicros = priced ?? reservation.estimate.costMicros ?? 0;
    return {
      ...ZERO_BUDGET_DIMENSIONS,
      turns: 1,
      providerCalls: 1,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      costMicros,
    };
  }

  private async selectFallbackAttempt(
    turn: AttemptLedgerScope,
    history: LLMMessage[],
    fallback: NonNullable<ProviderLedgerProtocol['fallback']>,
    sideEffects: ProviderLedgerProtocol['sideEffects']
  ) {
    const evidence = await fallback.read(turn);
    const effects = await sideEffects(turn, evidence.history.length > 0);
    const proposal = inspectPinnedFrontier(evidence, turn, effects);
    if (proposal.action === 'STOP') throw new FallbackAdmissionError(proposal.reason);
    const target = evidence.chain.find(t => t.providerType === proposal.target.providerType && t.modelId === proposal.target.modelId);
    if (!target) throw new FallbackAdmissionError('INVALID_CANDIDATE_SEQUENCE');

    const adapter = await fallback.resolve(turn.organizationId, target, this.providerRequest(history, target.modelId));
    const state = await this.cfg.budget.getState(turn);
    const estimate = this.estimateTurn(history, adapter.estimateCost);
    const fits = !!state && state.status === 'active' && !state.leaseActive &&
      state.executionGeneration === turn.executionGeneration &&
      BUDGET_DIMENSIONS.every(key => state.consumed[key] + (estimate[key] ?? 0) <= state.limits[key]);
    const admission = decideFallback({
      ...evidence, ...effects, scope: turn, ownershipValid: true, cancelled: false, deadlineExpired: false,
      eligible: [{ ...target, organizationId: turn.organizationId }], budgetAdmitted: fits,
    });
    if (admission.action === 'STOP') throw new FallbackAdmissionError(admission.reason);
    const enforcement = adapter.enforcement;
    const invoke = enforcement
      ? (request: ChatCompletionRequest) => enforcement.send(() => adapter.invoke(request))
      : adapter.invoke;
    return { ...target, ...adapter, invoke, nextOrdinal: admission.nextOrdinal };
  }

  /**
   * One provider turn with the single authoritative retry layer.
   *
   * Every physical attempt is its own durable reservation and settlement, so a
   * retry can never bypass budget accounting, and the shared deadline-aware
   * helper bounds the attempt count, backoff, Retry-After and cancellation.
   */
  private async runProviderTurn(
    history: LLMMessage[],
    turnNumber: number
  ): Promise<{
    response: Awaited<ReturnType<ILLMProvider['chatCompletion']>>;
    usage: ProviderUsageReading;
    budgetVersion?: number;
    attempts: number;
    price?: (i:number,o:number)=>number;
  }> {
    const policy = this.cfg.providerRetry ?? {};
    const events = this.cfg.events;

    try {
      const outcome = await withRetryDeadline(
        async (attempt) => {
          const durable = this.cfg.durableTurn;
          if (durable) {
            const ledger = this.cfg.attemptLedger;
            if (!ledger) throw new Error('LEDGER_REQUIRED');
            const scope = this.budgetScope();
            const checkOwner = async () => {
              if (!(await this.cfg.verifyOwnership?.())) throw new ExecutionFenceLostError();
            };
            let candidate: Awaited<ReturnType<AgentLoop['selectFallbackAttempt']>> | undefined;
            const fallback = durable.fallback;
            const result = await runDurableProviderAttempt({
              protocol: { ledger, sideEffects: durable.sideEffects },
              scope: { ...scope, logicalTurnId: deriveLogicalTurnId(scope.sessionId, turnNumber) },
              providerType: durable.providerType, model: this.cfg.model,
              ...(fallback && { select: async (turn) => {
                candidate = await this.selectFallbackAttempt(turn, history, fallback, durable.sideEffects);
                return candidate;
              } }),
              checkOwner, preflight: async () => {
                await checkOwner();
                await durable.checkCancellation();
                this.checkCancelled();
                if (this.remainingMs() <= 0) throw new DeadlineExceededError(this.effectiveDeadlineAt());
              },
              reserve: () => this.reserveTurn(history, turnNumber, candidate?.estimateCost),
              release: reservation => this.cfg.budget.release({ ...scope, leaseId: reservation.leaseId }),
              observationCancelled: () => !!this.cfg.signal?.aborted || this.remainingMs() <= 0,
              invoke: () => this.callProvider(history, candidate?.modelId, candidate?.invoke),
              usage: response => {
                const usage = this.readUsage(response);
                return usage.known ? usage : undefined;
              },
              settle: async (reservation, usage) => (await this.settleTurn(reservation,
                usage ? this.actualTurnDimensions({ ...usage, known: true }, reservation, candidate?.estimateCost) : undefined)).version,
            });
            return { ...result, usage: this.readUsage(result.response), attempts: attempt,...(candidate && {price:candidate.estimateCost}) };
          }
          // No new dispatch after cancellation, fence loss or deadline expiry.
          this.checkCancelled();
          this.checkTimeout();
          if (this.cfg.verifyOwnership) {
            const owned = await this.cfg.verifyOwnership();
            if (!owned) {
              // Fail closed: no reservation, no request, no ledger intent.
              throw new ExecutionFenceLostError();
            }
          }

          const reservation = await this.reserveTurn(history, turnNumber);

          let response: Awaited<ReturnType<ILLMProvider['chatCompletion']>>;
          try {
            response = await this.callProvider(history);
          } catch (error) {
            // The request was dispatched: the provider may have charged for it.
            // Never release; charge the reservation and record the uncertainty.
            await this.settleTurn(reservation);
            throw error;
          }

          const usage = this.readUsage(response);
          // Ownership is revalidated by the adapter at settlement time: a worker
          // that lost the lease gets a rejected settlement, never a commit.
          const settled = await this.settleTurn(
            reservation,
            usage.known ? this.actualTurnDimensions(usage, reservation) : undefined
          );
          return { response, usage, budgetVersion: settled.version, attempts: attempt };
        },
        {
          deadlineAt: this.effectiveDeadlineAt(),
          ...(this.cfg.signal ? { signal: this.cfg.signal } : {}),
          policy: {
            ...(this.cfg.durableTurn ? { maxAttempts: LEDGER_V1_ATTEMPTS }
              : policy.maxAttempts !== undefined ? { maxAttempts: policy.maxAttempts } : {}),
            ...(policy.baseDelayMs !== undefined ? { baseDelayMs: policy.baseDelayMs } : {}),
            ...(policy.maxDelayMs !== undefined ? { maxDelayMs: policy.maxDelayMs } : {}),
            ...(policy.jitterRatio !== undefined ? { jitterRatio: policy.jitterRatio } : {}),
          },
          onRetry: (info) => {
            this.emit(events, 'runtime.retry.scheduled', {
              attempt: info.attempt,
              delayMs: info.delayMs,
              errorName: (info.error as { name?: string } | undefined)?.name ?? 'unknown',
            }, turnNumber);
          },
        }
      );

      return outcome.value;
    } catch (error) {
      if (error instanceof RetryDeadlineError) {
        // The helper refuses to sleep past the deadline or after an abort.
        if (this.cfg.signal?.aborted) {
          const reason = this.cancellationReason();
          throw reason === 'DEADLINE_EXCEEDED'
            ? new DeadlineExceededError(this.effectiveDeadlineAt())
            : new CancelledError({ reason });
        }
        throw new DeadlineExceededError(this.effectiveDeadlineAt());
      }
      if (error instanceof RetryExhaustedError) {
        this.emit(events, 'runtime.retry.exhausted', {
          attempts: error.attempts,
          errorName: (error.lastError as { name?: string } | undefined)?.name ?? 'unknown',
        }, turnNumber);
        const last = error.lastError;
        const message =
          last instanceof Error ? last.message.slice(0, 500) : 'Provider retries exhausted';
        const wrapped = new Error(
          `Retry exhausted after ${error.attempts} attempt(s): ${message}`
        );
        wrapped.name = 'RetryExhaustedError';
        throw wrapped;
      }
      throw error;
    }
  }

  /**
   * Run the loop until completion, failure, cancellation, or a limit.
   */
  async run(messages: LLMMessage[]): Promise<AgentLoopResult> {
    const history: LLMMessage[] = [...messages];
    let stepsUsed = this.cfg.durableTurn?.committedStep ?? 0;
    let toolCallsUsed = 0;
    const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    let estimatedCostUsd = 0;
    let costKnown = false;
    let usageUnknown = false;
    let budgetVersion: number | undefined;
    let providerAttempts = 0;
    const events = this.cfg.events;
    const stepRecords: AgentLoopStepRecord[] = [];

    const recordStep = async (record: AgentLoopStepRecord) => {
      stepRecords.push(record);
      if (this.cfg.onStep) await this.cfg.onStep(record);
    };

    const pushMessage = async (msg: LLMMessage) => {
      history.push(msg);
      if (this.cfg.onMessage) await this.cfg.onMessage(msg);
    };

    /** Result fields shared by every early return. */
    const partial = () => ({
      messages: history,
      stepsUsed,
      toolCallsUsed,
      usage,
      ...(costKnown ? { estimatedCostUsd } : {}),
      ...(usageUnknown ? { usageUnknown: true } : {}),
      ...(budgetVersion !== undefined ? { budgetVersion } : {}),
      ...(providerAttempts > 0 ? { providerAttempts } : {}),
    });

    try {
      // Intentional infinite loop: all exits are explicit (return / throw).
      for (;;) {
        this.checkCancelled();
        this.checkTimeout();

        if (stepsUsed >= this.limits.maxSteps) {
          throw new LimitReachedError('maxSteps', this.limits.maxSteps, stepsUsed);
        }

        // Enforce token budget before making a new request
        if (this.limits.maxTokens !== undefined && usage.totalTokens >= this.limits.maxTokens) {
          throw new LimitReachedError('maxTokens', this.limits.maxTokens, usage.totalTokens);
        }
        // Enforce cost budget
        if (
          this.limits.maxCostUsd !== undefined &&
          costKnown &&
          estimatedCostUsd >= this.limits.maxCostUsd
        ) {
          throw new LimitReachedError('maxCostUsd', this.limits.maxCostUsd, estimatedCostUsd);
        }

        stepsUsed += 1;
        const stepStart = new Date();
        this.emit(events, 'runtime.llm.requested', {
          step: stepsUsed,
          messageCount: history.length,
        }, stepsUsed);

        const llmStart = Date.now();
        // Durable turn + provider-call accounting; throws before dispatch when
        // the budget cannot fit this turn.
        const {
          response,
          usage: turnUsage,
          budgetVersion: turnBudgetVersion,
          attempts: turnAttempts,
          price = this.cfg.estimateCost,
        } = await this.runProviderTurn(history, stepsUsed);
        if (turnBudgetVersion !== undefined) budgetVersion = turnBudgetVersion;
        providerAttempts = turnAttempts;
        const llmDuration = Date.now() - llmStart;

        if (turnUsage.known) {
          usage.inputTokens += turnUsage.inputTokens;
          usage.outputTokens += turnUsage.outputTokens;
          usage.totalTokens += turnUsage.totalTokens;
          if (price) {
            const stepCost = price(
              turnUsage.inputTokens,
              turnUsage.outputTokens
            );
            if (stepCost !== undefined) {
              estimatedCostUsd += stepCost;
              costKnown = true;
            }
          }
        } else {
          // Never present missing usage as zero: the durable budget already
          // charged the reservation and flagged the budget uncertain.
          usageUnknown = true;
          this.emit(events, 'runtime.budget.uncertain', {
            step: stepsUsed,
            reason: 'PROVIDER_USAGE_UNAVAILABLE',
          }, stepsUsed);
        }

        this.checkCancelled();

        this.emit(events, 'runtime.llm.completed', {
          step: stepsUsed,
          durationMs: llmDuration,
          finishReason: response.finishReason,
          usage: turnUsage.known ? response.usage : undefined,
          usageUnknown: !turnUsage.known,
        }, stepsUsed);

        // Final answer?
        if (response.toolCalls.length === 0) {
          const content = response.content ?? '';
          await pushMessage({ role: 'assistant', content });

          await recordStep({
            stepNumber: stepsUsed,
            stepType: 'llm',
            status: 'completed',
            input: { messageCount: history.length - 1 },
            output: { finishReason: response.finishReason, contentLength: content.length },
            startedAt: stepStart,
            completedAt: new Date(),
          });

          return {
            status: 'completed',
            output: content,
            ...partial(),
          };
        }

        // Tool call turn
        const assistantMessage: LLMMessage = {
          role: 'assistant',
          content: response.content,
          toolCalls: response.toolCalls,
        };
        await pushMessage(assistantMessage);

        await recordStep({
          stepNumber: stepsUsed,
          stepType: 'llm',
          status: 'completed',
          input: { messageCount: history.length - 1 },
          output: {
            finishReason: response.finishReason,
            toolCalls: response.toolCalls.map((t) => t.name),
          },
          startedAt: stepStart,
          completedAt: new Date(),
        });

        // Execute every requested tool call sequentially, checking limits each time.
        for (const toolCall of response.toolCalls) {
          this.checkCancelled();
          this.checkTimeout();

          if (toolCallsUsed >= this.limits.maxToolCalls) {
            throw new LimitReachedError('maxToolCalls', this.limits.maxToolCalls, toolCallsUsed);
          }
          toolCallsUsed += 1;

          const toolStart = new Date();
          this.emit(events, 'runtime.tool.requested', {
            tool: toolCall.name,
            toolCallId: toolCall.id,
            step: stepsUsed,
          }, stepsUsed);

          // Re-validate availability server-side: never trust the model.
          const available = this.cfg.allowedTools.includes(toolCall.name);
          let resultContent: string;
          let isError: boolean;
          let toolDurationMs = 0;

          if (!available) {
            resultContent = `Tool '${toolCall.name}' is not permitted for this employee.`;
            isError = true;
          } else {
            const execStart = Date.now();
            const result = await this.cfg.executor.execute(toolCall, {
              taskId: this.cfg.runtimeContext.taskId,
              sessionId: this.cfg.runtimeContext.sessionId,
              organizationId: this.cfg.runtimeContext.organizationId,
              employeeId: this.cfg.runtimeContext.employeeId,
              stepNumber: stepsUsed,
              allowedTools: this.cfg.allowedTools,
              ...(this.cfg.runtimeContext.executionGeneration !== undefined
                ? { executionGeneration: this.cfg.runtimeContext.executionGeneration }
                : {}),
              ...(this.cfg.signal ? { signal: this.cfg.signal } : {}),
            });
            toolDurationMs = result.durationMs || Date.now() - execStart;

            // A budget refusal is terminal: no further provider or tool call may
            // start, and the reason must reach the task unchanged.
            if (result.status === 'budget_exhausted') {
              const reason = result.errorCode ?? '';
              throw new BudgetExhaustedError(
                isBudgetExhaustionReason(reason) ? reason : 'MAX_TOOL_CALLS_EXCEEDED',
                { dimension: 'toolCalls' }
              );
            }

            // Ownership loss is terminal too: nothing this attempt produced may
            // be committed, including the remaining tool calls.
            if (result.errorCode === 'EXECUTION_FENCE_LOST') {
              throw new ExecutionFenceLostError(
                'Execution ownership was lost during tool execution'
              );
            }
            if (
              result.errorCode === 'BUDGET_SETTLEMENT_FAILED' ||
              result.errorCode === 'BUDGET_LEASE_HELD' ||
              result.errorCode === 'BUDGET_LEASE_UNCERTAIN' ||
              result.errorCode === 'BUDGET_LEASE_LOST' ||
              result.errorCode === 'BUDGET_NOT_FOUND'
            ) {
              throw new BudgetRejectedError(result.errorCode);
            }

            // Approval gate: suspend without failing or completing.
            if (result.status === 'approval_required') {
              this.emit(events, 'runtime.tool.completed', {
                tool: toolCall.name,
                toolCallId: toolCall.id,
                approvalRequired: true,
                approvalId: result.approvalId,
              }, stepsUsed);

              await recordStep({
                stepNumber: stepsUsed,
                stepType: 'tool',
                status: 'completed',
                input: { tool: toolCall.name, arguments: toolCall.arguments },
                output: { approvalRequired: true, approvalId: result.approvalId },
                startedAt: toolStart,
                completedAt: new Date(),
              });

              return {
                status: 'suspended',
                ...partial(),
                approval: {
                  approvalId: result.approvalId ?? '',
                  toolName: toolCall.name,
                  toolCallId: toolCall.id,
                  arguments: toolCall.arguments,
                },
              };
            }

            // A handler that may still be running makes the outcome uncertain;
            // surface it so operators can see reconciliation demand.
            if (result.metadata?.outcomeUncertain === true) {
              this.emit(events, 'runtime.tool.uncertain', {
                tool: toolCall.name,
                toolCallId: toolCall.id,
                reason: result.errorCode ?? 'OUTCOME_UNCERTAIN',
              }, stepsUsed);
            }

            resultContent = result.content;
            isError = result.isError;
          }

          await pushMessage({
            role: 'tool',
            content: resultContent,
            toolCallId: toolCall.id,
            name: toolCall.name,
          });

          await recordStep({
            stepNumber: stepsUsed,
            stepType: 'tool',
            status: isError ? 'failed' : 'completed',
            input: { tool: toolCall.name, arguments: toolCall.arguments },
            output: { resultLength: resultContent.length },
            ...(isError ? { error: resultContent.slice(0, 500) } : {}),
            startedAt: toolStart,
            completedAt: new Date(),
          });

          this.emit(events, 'runtime.tool.completed', {
            tool: toolCall.name,
            toolCallId: toolCall.id,
            isError,
            durationMs: toolDurationMs,
          }, stepsUsed);
        }
      }
    } catch (error) {
      if (error instanceof DeadlineExceededError) {
        // Deadline is a limit, not a cancellation: the machine-readable reason
        // flows through the existing limit path and the task state machine.
        return {
          status: 'limit_reached',
          ...partial(),
          error: 'Execution limit reached: EXECUTION_DEADLINE_EXCEEDED',
          limitReached: { type: 'EXECUTION_DEADLINE_EXCEEDED', value: error.limitValue },
        };
      }
      if (error instanceof CancelledError) {
        return {
          status: 'cancelled',
          ...partial(),
          cancelReason: error.reason,
          error: `Execution cancelled (${error.reason})`,
        };
      }
      if (error instanceof BudgetExhaustedError) {
        return {
          status: 'limit_reached',
          ...partial(),
          error: error.message,
          limitReached: { type: error.limitType, value: error.limitValue },
          budgetStop: {
            reason: error.code,
            classification: 'exhausted',
            ...(error.dimension ? { dimension: error.dimension } : {}),
            limit: error.limitValue,
            consumed: error.currentValue,
          },
        };
      }
      if (error instanceof BudgetRejectedError) {
        return {
          status: 'failed',
          ...partial(),
          error: error.message,
          budgetStop: { reason: error.code, classification: 'unavailable' },
        };
      }
      if (error instanceof ExecutionFenceLostError) {
        return {
          status: 'failed',
          ...partial(),
          fenceLost: true,
          error: `${error.code}: ${error.message}`,
        };
      }
      if (error instanceof LimitReachedError) {
        return {
          status: 'limit_reached',
          ...partial(),
          error: error.message,
          limitReached: { type: error.limitType, value: error.limitValue },
        };
      }
      return {
        status: 'failed',
        ...partial(),
        error: safeErrorMessage(error),
      };
    }
  }

  /**
   * One physical provider request with abort + deadline propagation.
   *
   * The signal is handed to the adapter (which aborts the HTTP request), and the
   * local timer aborts it too when the effective deadline is reached. An abort
   * proves only that the transport was cancelled, never that the remote call was
   * not billed — callers must therefore settle conservatively.
   */
  private providerRequest(messages: LLMMessage[], model: string): ChatCompletionRequest {
    return {messages,model,...(this.cfg.temperature !== undefined && {temperature:this.cfg.temperature}),
      ...(this.cfg.maxOutputTokens !== undefined && {maxTokens:this.cfg.maxOutputTokens}),
      ...(this.cfg.tools?.length && {tools:this.cfg.tools})};
  }

  private async callProvider(messages: LLMMessage[],model=this.cfg.model,invoke?:ILLMProvider['chatCompletion']) {
    const send = invoke ?? this.cfg.provider?.chatCompletion.bind(this.cfg.provider);
    if (!send) throw new Error('PROVIDER_UNAVAILABLE');
    const remainingMs = Math.max(1, this.remainingMs());
    const attemptController = new AbortController();
    const deadlineIsBinding =
      this.cfg.deadlineAt !== undefined && this.cfg.deadlineAt <= this.effectiveDeadlineAt();

    const request = {
      ...this.providerRequest(messages,model),
      signal:
        this.cfg.signal !== undefined
          ? AbortSignal.any([attemptController.signal, this.cfg.signal])
          : attemptController.signal,
    };

    const abortAndReject = (reject: (error: unknown) => void, error: unknown) => {
      if (!attemptController.signal.aborted) {
        try {
          attemptController.abort('PROVIDER_TIMEOUT');
        } catch {
          /* aborts are best effort */
        }
        this.emit(this.cfg.events, 'runtime.provider.aborted', {
          deadlineBinding: deadlineIsBinding,
        });
      }
      reject(error);
    };

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutTimer = setTimeout(() => {
        abortAndReject(
          reject,
          deadlineIsBinding
            ? new DeadlineExceededError(this.effectiveDeadlineAt())
            : new LimitReachedError(
                'timeout',
                this.limits.timeoutSeconds,
                Math.ceil(remainingMs / 1000)
              )
        );
      }, remainingMs);
      if (timeoutTimer.unref) timeoutTimer.unref();
    });

    const racers: Promise<unknown>[] = [
      send(request),
      timeoutPromise,
    ];

    if (this.cfg.signal) {
      const signal = this.cfg.signal;
      racers.push(
        new Promise<never>((_, reject) => {
          const onAbort = () => {
            const reason = this.cancellationReason();
            reject(
              reason === 'DEADLINE_EXCEEDED'
                ? new DeadlineExceededError(this.effectiveDeadlineAt())
                : new CancelledError({ reason })
            );
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        })
      );
    }

    try {
      return (await Promise.race(racers)) as Awaited<
        ReturnType<ILLMProvider['chatCompletion']>
      >;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
    }
  }
}

/**
 * Never leak raw provider payloads or credentials into persisted error strings.
 */
function safeErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    const msg = error.message || 'Unknown error';
    return msg.length > 2000 ? msg.slice(0, 2000) : msg;
  }
  return 'Unknown runtime error';
}

export { estimateTokens };
