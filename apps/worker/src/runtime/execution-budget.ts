// =============================================================================
// Durable Execution Budget (P29-3b)
// =============================================================================
// Single-document atomic lease per task execution. An exclusive active lease
// prevents concurrent attempts from overspending. Limits are only ever
// tightened (`$min`), never raised. A lease that expires is NOT silently
// stolen: the provider may already have charged, so recovery must settle or
// mark it uncertain before another attempt can acquire budget.
import type { IExecutionBudgetDocument } from '@ai-coworker/database';
import type { BudgetDimension, BudgetDimensions, BudgetExhaustionReason, BudgetState } from '@ai-coworker/agent-runtime';
import mongoose from 'mongoose';
import { ExecutionBudgetModel, availableReceiptSlot, settlementReceipt } from '@ai-coworker/database';
import { BUDGET_DIMENSIONS, DIMENSION_EXHAUSTION_REASON, ZERO_BUDGET_DIMENSIONS, isBudgetExhaustionReason, } from '@ai-coworker/agent-runtime';
export const ZERO_DIMENSIONS: BudgetDimensions = { ...ZERO_BUDGET_DIMENSIONS };
export const DIMENSION_KEYS = Object.keys(ZERO_DIMENSIONS) as Array<keyof BudgetDimensions>;
export const DEFAULT_BUDGET_LIMITS: BudgetDimensions = {
    turns: 25,
    providerCalls: 25,
    inputTokens: 200_000,
    outputTokens: 50_000,
    totalTokens: 250_000,
    costMicros: 5_000_000,
    toolCalls: 40,
};
/** Most restrictive value for each dimension (lower trust cannot raise limits). */
export function mostRestrictiveLimits(...candidates: Array<Partial<BudgetDimensions> | undefined>): BudgetDimensions {
    const result = { ...DEFAULT_BUDGET_LIMITS };
    for (const candidate of candidates) {
        if (!candidate)
            continue;
        for (const key of DIMENSION_KEYS) {
            const value = candidate[key];
            if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
                result[key] = Math.min(result[key], value);
            }
        }
    }
    return result;
}
/**
 * Read a persisted dimension set field by field.
 *
 * Mongoose subdocuments are Document instances: spreading them copies internal
 * properties, not schema fields, so a plain `{...doc.limits}` silently yields
 * zeros. Every read of a persisted dimension set must go through this helper.
 */
export function readDimensions(source: Partial<BudgetDimensions> | null | undefined): BudgetDimensions {
    const result = { ...ZERO_DIMENSIONS };
    if (!source)
        return result;
    for (const key of DIMENSION_KEYS) {
        const value = source[key];
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
            result[key] = value;
        }
    }
    return result;
}
export function exhaustedDimension(budget: {
    limits: BudgetDimensions;
    consumed: BudgetDimensions;
}): BudgetExhaustionReason | null {
    if (budget.consumed.turns >= budget.limits.turns)
        return 'MAX_TURNS_EXCEEDED';
    if (budget.consumed.providerCalls >= budget.limits.providerCalls) {
        return 'MAX_PROVIDER_CALLS_EXCEEDED';
    }
    if (budget.consumed.toolCalls >= budget.limits.toolCalls)
        return 'MAX_TOOL_CALLS_EXCEEDED';
    if (budget.consumed.totalTokens >= budget.limits.totalTokens ||
        budget.consumed.inputTokens >= budget.limits.inputTokens ||
        budget.consumed.outputTokens >= budget.limits.outputTokens) {
        return 'TOKEN_BUDGET_EXCEEDED';
    }
    if (budget.consumed.costMicros >= budget.limits.costMicros)
        return 'COST_BUDGET_EXCEEDED';
    return null;
}
function estimatedDimensions(input?: Partial<BudgetDimensions>): BudgetDimensions {
    const result = { ...ZERO_DIMENSIONS };
    if (!input)
        return result;
    for (const key of DIMENSION_KEYS) {
        const value = input[key];
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
            result[key] = value;
        }
    }
    return result;
}
export interface AcquireBudgetInput {
    sessionId?: string;
    taskId: string;
    organizationId: string;
    executionGeneration: number;
    leaseId: string;
    estimated?: Partial<BudgetDimensions>;
    ttlMs?: number;
    now?: Date;
}
export type AcquireBudgetResult = {
    ok: true;
    budget: IExecutionBudgetDocument;
} | {
    ok: false;
    reason: 'LEASE_HELD' | 'LEASE_UNCERTAIN' | 'RECEIPT_UNAVAILABLE' | 'BUDGET_EXHAUSTED' | 'NOT_CURRENT_GENERATION' | 'NOT_FOUND';
    budget?: IExecutionBudgetDocument | null;
};
/** Create or tighten the durable budget for a task. */
export async function ensureBudget(input: {
    taskId: string;
    organizationId: string;
    limits: Partial<BudgetDimensions>;
}): Promise<IExecutionBudgetDocument> {
    const limits = { ...DEFAULT_BUDGET_LIMITS, ...input.limits };
    const existing = await ExecutionBudgetModel.findOne({
        taskId: input.taskId,
        organizationId: input.organizationId,
    });
    if (existing) {
        const $min: Partial<Record<`limits.${BudgetDimension}`, number>> = {};
        for (const key of DIMENSION_KEYS)
            $min[`limits.${key}`] = limits[key];
        return (await ExecutionBudgetModel.findOneAndUpdate({ _id: existing._id, organizationId: input.organizationId }, { $min, $inc: { version: 1 } }, { new: true }))!;
    }
    try {
        return await ExecutionBudgetModel.create({
            taskId: input.taskId,
            organizationId: input.organizationId,
            executionGeneration: 1,
            limits,
            consumed: { ...ZERO_DIMENSIONS },
            activeLease: null,
            status: 'active',
            version: 0,
        });
    }
    catch (error) {
        // Unique index race: fall back to the tightened-update path.
        if ((error as { code?: unknown }).code === 11000) {
            return ensureBudget(input);
        }
        throw error;
    }
}
/**
 * Atomically acquire the exclusive lease if the estimated reservation fits.
 * An expired lease is reported as LEASE_UNCERTAIN, not stolen.
 */
export async function acquireBudgetLease(input: AcquireBudgetInput): Promise<AcquireBudgetResult> {
    if (!input.leaseId || input.leaseId.length > 100 || (input.sessionId?.length ?? 0) > 100) {
        return { ok: false, reason: 'RECEIPT_UNAVAILABLE' };
    }
    const now = input.now ?? new Date();
    const estimated = estimatedDimensions(input.estimated);
    const ttlMs = input.ttlMs ?? 15 * 60_000;
    const expiresAt = new Date(now.getTime() + ttlMs);
    const capacity = DIMENSION_KEYS.map((key) => ({
        $lte: [
            {
                $add: [
                    { $ifNull: [`$consumed.${key}`, 0] },
                    estimated[key],
                ],
            },
            { $ifNull: [`$limits.${key}`, 0] },
        ],
    }));
    // Leave room for a bounded receipt, the active lease, and recovery metadata.
    const receiptCapacity = {
        ...availableReceiptSlot(input.leaseId),
        $expr: { $lt: [{ $bsonSize: '$$ROOT' }, 16 * 1024 * 1024 - 8192] },
    };
    const updated = await ExecutionBudgetModel.findOneAndUpdate({
        taskId: input.taskId,
        organizationId: input.organizationId,
        executionGeneration: input.executionGeneration,
        status: 'active',
        $and: [
            { activeLease: null },
            receiptCapacity,
            { $expr: { $and: capacity } },
        ],
    }, {
        $set: {
            activeLease: {
                leaseId: input.leaseId,
                executionGeneration: input.executionGeneration,
                ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
                estimated,
                createdAt: now,
                expiresAt,
            },
        },
        $inc: { version: 1 },
    }, { new: true });
    if (updated)
        return { ok: true, budget: updated };
    const current = await ExecutionBudgetModel.findOne({
        taskId: input.taskId,
        organizationId: input.organizationId,
    });
    if (!current)
        return { ok: false, reason: 'NOT_FOUND' };
    if (current.executionGeneration !== input.executionGeneration) {
        return { ok: false, reason: 'NOT_CURRENT_GENERATION', budget: current };
    }
    if (current.status === 'exhausted' || current.status === 'completed') {
        return { ok: false, reason: 'BUDGET_EXHAUSTED', budget: current };
    }
    if (current.activeLease) {
        const expired = current.activeLease.expiresAt.getTime() <= now.getTime();
        return { ok: false, reason: expired ? 'LEASE_UNCERTAIN' : 'LEASE_HELD', budget: current };
    }
    if (!await ExecutionBudgetModel.exists({ _id: current._id, ...receiptCapacity })) {
        return { ok: false, reason: 'RECEIPT_UNAVAILABLE', budget: current };
    }
    return { ok: false, reason: 'BUDGET_EXHAUSTED', budget: current };
}
/**
 * Settle a lease. Unknown usage charges the reservation (conservative) and marks
 * the budget uncertain; a stale generation cannot settle.
 */
export async function settleBudgetLease(input: {
    taskId: string;
    organizationId: string;
    executionGeneration: number;
    leaseId: string;
    actual?: Partial<BudgetDimensions>;
    uncertain?: boolean;
    exhaustedReason?: BudgetExhaustionReason;
}): Promise<{
    ok: boolean;
    budget?: IExecutionBudgetDocument;
}> {
    const current = await ExecutionBudgetModel.findOne({
        taskId: input.taskId,
        organizationId: input.organizationId,
    });
    if (!current || current.executionGeneration !== input.executionGeneration) {
        return { ok: false };
    }
    if (!current.activeLease || current.activeLease.leaseId !== input.leaseId) {
        return { ok: false };
    }
    if (current.activeLease.executionGeneration !== undefined &&
        current.activeLease.executionGeneration !== input.executionGeneration) return { ok: false };
    const conservative = input.uncertain === true || input.actual === undefined;
    const reserved = readDimensions(current.activeLease.estimated);
    // Actual dimensions win; dimensions the caller omitted keep the reservation
    // (conservative). Dimensions are read explicitly: a mongoose subdocument is
    // not spreadable, so `{...estimated}` would silently charge zeros.
    const charged = conservative
        ? reserved
        : { ...reserved, ...readDimensions(input.actual) };
    const $inc: { version: number } & Partial<Record<`consumed.${BudgetDimension}`, number>> = { version: 1 };
    for (const key of DIMENSION_KEYS) {
        if (charged[key] !== undefined)
            $inc[`consumed.${key}`] = charged[key];
    }
    const updated = await ExecutionBudgetModel.findOneAndUpdate({
        _id: current._id,
        organizationId: input.organizationId,
        executionGeneration: input.executionGeneration,
        'activeLease.leaseId': input.leaseId,
        'activeLease.executionGeneration': current.activeLease.executionGeneration ?? null,
        ...availableReceiptSlot(input.leaseId),
    }, {
        $inc,
        $push: { settlementReceipts: settlementReceipt(current.activeLease, conservative ? 'conservative' : 'actual', charged) },
        $set: {
            activeLease: null,
            ...(conservative ? { uncertain: true } : {}),
            ...(input.exhaustedReason ? { status: 'exhausted', exhaustedReason: input.exhaustedReason } : {}),
        },
    }, { new: true });
    return { ok: Boolean(updated), ...(updated ? { budget: updated } : {}) };
}
/** Release a lease only when the operation is known not to have executed. */
export async function releaseBudgetLease(input: {
    taskId: string;
    organizationId: string;
    executionGeneration: number;
    leaseId: string;
}): Promise<boolean> {
    const filter = {
        taskId: input.taskId, organizationId: input.organizationId, executionGeneration: input.executionGeneration,
        'activeLease.leaseId': input.leaseId,
    };
    const budget = await ExecutionBudgetModel.findOne(filter).select('activeLease').lean();
    const lease = budget?.activeLease;
    if (!lease || (lease.executionGeneration !== undefined && lease.executionGeneration !== input.executionGeneration)) return false;
    const updated = await ExecutionBudgetModel.findOneAndUpdate({
        ...filter, 'activeLease.executionGeneration': lease.executionGeneration ?? null, ...availableReceiptSlot(input.leaseId),
    }, {
        $set: { activeLease: null }, $inc: { version: 1 },
        $push: { settlementReceipts: settlementReceipt(lease, 'released_unused', ZERO_DIMENSIONS) },
    });
    return Boolean(updated);
}
export async function markBudgetExhausted(input: {
    taskId: string;
    organizationId: string;
    executionGeneration: number;
    reason: BudgetExhaustionReason;
}): Promise<boolean> {
    const updated = await ExecutionBudgetModel.findOneAndUpdate({
        taskId: input.taskId,
        organizationId: input.organizationId,
        executionGeneration: input.executionGeneration,
        status: 'active',
    }, { $set: { status: 'exhausted', exhaustedReason: input.reason }, $inc: { version: 1 } });
    return Boolean(updated);
}
export async function getBudget(taskId: string, organizationId: string): Promise<IExecutionBudgetDocument | null> {
    if (!mongoose.isValidObjectId(taskId) || !mongoose.isValidObjectId(organizationId)) {
        return null;
    }
    return ExecutionBudgetModel.findOne({ taskId, organizationId });
}
// -----------------------------------------------------------------------------
// P29-3g.1 — runtime integration helpers
// -----------------------------------------------------------------------------
/**
 * Move the durable budget onto a strictly newer execution generation.
 *
 * A budget is one document per task, so a retry (which always claims a newer
 * generation) must be able to adopt it. Adoption changes **only** the fencing
 * column: consumed dimensions and the exclusive lease are untouched, so a new
 * attempt can never reset or erase what previous attempts consumed. It never
 * steals a lease either — acquisition still fails while a lease is active.
 *
 * The caller must already have proven ownership of `executionGeneration`
 * (the worker budget adapter verifies this before calling).
 */
export async function advanceBudgetGeneration(input: {
    taskId: string;
    organizationId: string;
    executionGeneration: number;
}): Promise<boolean> {
    if (!mongoose.isValidObjectId(input.taskId) || !mongoose.isValidObjectId(input.organizationId)) {
        return false;
    }
    const updated = await ExecutionBudgetModel.findOneAndUpdate({
        taskId: input.taskId,
        organizationId: input.organizationId,
        executionGeneration: { $lt: input.executionGeneration },
    }, { $set: { executionGeneration: input.executionGeneration }, $inc: { version: 1 } }, { new: true })
        .select('_id')
        .lean();
    return Boolean(updated);
}
/**
 * The first dimension whose remaining capacity cannot cover the reservation.
 * Priority follows the runtime's dimension order so the reported reason is
 * deterministic.
 */
export function blockingDimension(input: {
    consumed: BudgetDimensions;
    limits: BudgetDimensions;
    estimated?: Partial<BudgetDimensions>;
}): {
    dimension: BudgetDimension;
    reason: BudgetExhaustionReason;
} | null {
    for (const dimension of BUDGET_DIMENSIONS) {
        const want = input.estimated?.[dimension] ?? 0;
        const consumed = input.consumed[dimension] ?? 0;
        const limit = input.limits[dimension] ?? 0;
        if (consumed + want > limit) {
            return { dimension, reason: DIMENSION_EXHAUSTION_REASON[dimension] };
        }
    }
    return null;
}
/**
 * Explain why an acquisition was refused as BUDGET_EXHAUSTED. Uses the recorded
 * reason when present, then the exact blocking dimension, then the existing
 * "at or over a limit" projection.
 */
export function classifyExhaustion(
    budget: Pick<IExecutionBudgetDocument, 'limits' | 'consumed' | 'exhaustedReason'>,
    estimated?: Partial<BudgetDimensions>
): { reason: BudgetExhaustionReason; dimension?: BudgetDimension } {
    if (budget.exhaustedReason && isBudgetExhaustionReason(budget.exhaustedReason)) {
        return { reason: budget.exhaustedReason };
    }
    const blocking = blockingDimension({
        consumed: readDimensions(budget.consumed),
        limits: readDimensions(budget.limits),
        ...(estimated ? { estimated } : {}),
    });
    if (blocking)
        return blocking;
    const atLimit = exhaustedDimension({
        limits: readDimensions(budget.limits),
        consumed: readDimensions(budget.consumed),
    });
    // Nothing is at its limit yet the reservation could not fit: report the most
    // restrictive enforceable dimension rather than inventing a new reason.
    return { reason: atLimit ?? 'MAX_PROVIDER_CALLS_EXCEEDED' };
}
/** Project a persisted budget document onto the runtime's budget state. */
export function toBudgetState(budget: IExecutionBudgetDocument): BudgetState {
    return {
        taskId: String(budget.taskId),
        organizationId: String(budget.organizationId),
        executionGeneration: budget.executionGeneration,
        limits: readDimensions(budget.limits),
        consumed: readDimensions(budget.consumed),
        status: budget.status,
        uncertain: Boolean(budget.uncertain),
        ...(budget.exhaustedReason ? { exhaustedReason: budget.exhaustedReason } : {}),
        leaseActive: Boolean(budget.activeLease),
        version: budget.version ?? 0,
    };
}
