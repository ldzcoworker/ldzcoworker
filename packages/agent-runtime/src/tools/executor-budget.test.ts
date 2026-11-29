// =============================================================================
// Tool Executor — Durable Tool-Call Budget (P29-3g.1)
// =============================================================================
// Verifies the real ToolExecutor path: reservation happens after the approval
// gate, before the idempotency receipt, blocks the handler on refusal, and
// never releases a reservation whose side effect may have happened.

import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { ToolExecutor } from './executor.js';
import { ToolRegistry } from './registry.js';
import { PermissionEngine } from './permissions.js';
import { createFakeBudget } from '../core/budget.fixture.js';
import type { IToolDefinition } from './types.js';
import type { ApprovalPort } from './approval.js';
import type { ReceiptPort, ReceiptBeginResult } from './receipts.js';

const TOOL = 'test.write';

function makeTool(overrides: Partial<IToolDefinition> = {}): IToolDefinition {
  return {
    name: TOOL,
    version: '1.0.0',
    description: 'write',
    category: 'utility',
    parameters: { type: 'object', properties: { value: { type: 'string' } } },
    inputSchema: z.object({ value: z.string() }),
    permissions: {
      actions: ['write'],
      riskLevel: 'write_reversible',
      requiresApproval: false,
      idempotent: false,
      maxDurationMs: 2_000,
      maxOutputBytes: 1_024,
    },
    enabledByDefault: true,
    handler: async () => ({ content: 'written' }),
    ...overrides,
  };
}

function ctx(overrides: Record<string, unknown> = {}) {
  return {
    taskId: 'task-1',
    sessionId: 'session-1',
    organizationId: 'org-1',
    employeeId: 'employee-1',
    stepNumber: 1,
    allowedTools: [TOOL],
    executionGeneration: 1,
    ...overrides,
  } as Parameters<ToolExecutor['execute']>[1];
}

function fakeApprovals(overrides: Partial<ApprovalPort> = {}): ApprovalPort {
  return {
    async createOrGetPending() {
      return { approvalId: 'approval-1', created: true };
    },
    async findGrant() {
      return null;
    },
    async claim() {
      return { ok: true };
    },
    async consume() {
      return true;
    },
    ...overrides,
  } as ApprovalPort;
}

function fakeReceipts(options: {
  begin?: () => Promise<ReceiptBeginResult>;
  events?: string[];
} = {}): ReceiptPort & { completions: Array<{ status: string; errorCode?: string }> } {
  const completions: Array<{ status: string; errorCode?: string }> = [];
  let counter = 0;
  return {
    completions,
    async begin() {
      options.events?.push('receipt:begin');
      if (options.begin) return options.begin();
      counter += 1;
      return { receiptId: `receipt-${counter}` };
    },
    async complete(_id, completion) {
      completions.push({
        status: completion.status,
        ...(completion.errorCode ? { errorCode: completion.errorCode } : {}),
      });
    },
  };
}

function build(options: {
  tool?: IToolDefinition;
  budget: ReturnType<typeof createFakeBudget>['port'];
  approvals?: ApprovalPort;
  receipts?: ReceiptPort;
  ownership?: boolean[];
}) {
  const registry = new ToolRegistry();
  registry.register(options.tool ?? makeTool());
  const ownership = options.ownership ?? [true, true, true];
  let ownershipChecks = 0;
  const executor = new ToolExecutor({
    registry,
    approvals: options.approvals ?? fakeApprovals(),
    receipts: options.receipts ?? fakeReceipts(),
    budget: options.budget,
    policyFor: async () => ({}),
    permissions: new PermissionEngine({
      evaluate: () => ({
        allowed: true,
        code: 'ALLOWED',
        requiresApproval: false,
        effectiveMaxOutputBytes: 1_024,
        effectiveMaxDurationMs: 2_000,
      }),
    } as never),
    assertOwnership: async () => ownership[Math.min(ownershipChecks++, ownership.length - 1)]!,
  });
  return { executor };
}

describe('ToolExecutor — durable tool-call budget', () => {
  it('settles exactly one tool call for a successful execution', async () => {
    const { port, state } = createFakeBudget();
    const { executor } = build({ budget: port });

    const result = await executor.execute(
      { id: 'call-1', name: TOOL, arguments: { value: 'x' } },
      ctx()
    );

    expect(result.status).toBe('ok');
    expect(state.reserveCalls).toBe(1);
    expect(state.settleCalls).toBe(1);
    expect(state.consumed.toolCalls).toBe(1);
    expect(state.lease).toBeNull();
  });

  it('blocks the handler and creates no receipt when the tool budget is exhausted', async () => {
    const { port, state } = createFakeBudget({ limits: { toolCalls: 0, turns: 10 } });
    const handler = vi.fn(async () => ({ content: 'must not run' }));
    const receipts = fakeReceipts();
    const { executor } = build({
      budget: port,
      tool: makeTool({ handler }),
      receipts,
    });

    const result = await executor.execute(
      { id: 'call-1', name: TOOL, arguments: { value: 'x' } },
      ctx()
    );

    expect(result.status).toBe('budget_exhausted');
    expect(result.errorCode).toBe('MAX_TOOL_CALLS_EXCEEDED');
    expect(result.isError).toBe(true);
    expect(handler).not.toHaveBeenCalled();
    expect(receipts.completions).toHaveLength(0);
    expect(state.consumed.toolCalls).toBe(0);
  });

  it('reserves before the idempotency receipt is written', async () => {
    const events: string[] = [];
    const { port } = createFakeBudget();
    const receipts = fakeReceipts({ events });
    const { executor } = build({ budget: port, receipts });
    const originalReserve = port.reserve.bind(port);
    (port as { reserve: typeof port.reserve }).reserve = async (input) => {
      events.push('budget:reserve');
      return originalReserve(input);
    };

    await executor.execute({ id: 'call-1', name: TOOL, arguments: { value: 'x' } }, ctx());

    expect(events).toEqual(['budget:reserve', 'receipt:begin']);
  });

  it('does not reserve any budget for an approval-suspended invocation', async () => {
    const { port, state } = createFakeBudget();
    const handler = vi.fn(async () => ({ content: 'no' }));
    const { executor } = build({
      budget: port,
      tool: makeTool({
        handler,
        permissions: {
          ...makeTool().permissions,
          requiresApproval: true,
        },
      }),
    });

    const result = await executor.execute(
      { id: 'call-1', name: TOOL, arguments: { value: 'x' } },
      ctx()
    );

    expect(result.status).toBe('approval_required');
    expect(handler).not.toHaveBeenCalled();
    expect(state.reserveCalls).toBe(0);
    expect(state.consumed.toolCalls).toBe(0);
  });

  it('releases the reservation when a completed receipt is replayed', async () => {
    const { port, state } = createFakeBudget();
    const receipts = fakeReceipts({
      begin: async () => ({
        receiptId: 'receipt-1',
        duplicate: { status: 'completed', content: 'cached' },
      }),
    });
    const handler = vi.fn(async () => ({ content: 'fresh' }));
    const { executor } = build({ budget: port, receipts, tool: makeTool({ handler }) });

    const result = await executor.execute(
      { id: 'call-1', name: TOOL, arguments: { value: 'x' } },
      ctx()
    );

    expect(result.content).toBe('cached');
    expect(handler).not.toHaveBeenCalled();
    // Nothing executed now, so the reservation is released (not charged).
    expect(state.releaseCalls).toBe(1);
    expect(state.consumed.toolCalls).toBe(0);
  });

  it('releases the reservation for a duplicate in-flight invocation', async () => {
    const { port, state } = createFakeBudget();
    const receipts = fakeReceipts({
      begin: async () => ({ receiptId: 'receipt-1', duplicate: { status: 'in_flight' } }),
    });
    const { executor } = build({ budget: port, receipts });

    const result = await executor.execute(
      { id: 'call-1', name: TOOL, arguments: { value: 'x' } },
      ctx()
    );

    expect(result.errorCode).toBe('DUPLICATE_IN_FLIGHT');
    expect(state.releaseCalls).toBe(1);
    expect(state.consumed.toolCalls).toBe(0);
  });

  it('charges conservatively when the handler times out', async () => {
    const { port, state } = createFakeBudget();
    const { executor } = build({
      budget: port,
      tool: makeTool({
        permissions: { ...makeTool().permissions, maxDurationMs: 10 },
        handler: () => new Promise((resolve) => setTimeout(() => resolve({ content: 'late' }), 500)),
      }),
    });

    const result = await executor.execute(
      { id: 'call-1', name: TOOL, arguments: { value: 'x' } },
      ctx()
    );

    expect(result.errorCode).toBe('TOOL_TIMEOUT');
    expect(state.settlements[0]?.uncertain).toBe(true);
    expect(state.consumed.toolCalls).toBe(1);
    expect(state.uncertain).toBe(true);
  });

  it('never settles or releases after ownership is lost following the side effect', async () => {
    const { port, state } = createFakeBudget();
    // ownership probes: [before request, before side effect, after handler]
    const { executor } = build({ budget: port, ownership: [true, true, false] });

    const result = await executor.execute(
      { id: 'call-1', name: TOOL, arguments: { value: 'x' } },
      ctx()
    );

    expect(result.errorCode).toBe('EXECUTION_FENCE_LOST');
    expect(state.settleCalls).toBe(0);
    expect(state.releaseCalls).toBe(0);
    // The reservation stays accounted until it is reconciled.
    expect(state.lease).not.toBeNull();
  });

  it('releases the reservation when ownership is lost before the side effect', async () => {
    const { port, state } = createFakeBudget();
    const handler = vi.fn(async () => ({ content: 'must not run' }));
    const { executor } = build({
      budget: port,
      tool: makeTool({ handler }),
      ownership: [true, false, true],
    });

    const result = await executor.execute(
      { id: 'call-1', name: TOOL, arguments: { value: 'x' } },
      ctx()
    );

    expect(result.errorCode).toBe('EXECUTION_FENCE_LOST');
    expect(handler).not.toHaveBeenCalled();
    expect(state.releaseCalls).toBe(1);
    expect(state.consumed.toolCalls).toBe(0);
  });

  it('returns a fence loss when the reservation itself is fenced out', async () => {
    const { port, state } = createFakeBudget();
    state.owned = false;
    const { executor } = build({ budget: port });

    const result = await executor.execute(
      { id: 'call-1', name: TOOL, arguments: { value: 'x' } },
      ctx()
    );

    expect(result.errorCode).toBe('EXECUTION_FENCE_LOST');
    expect(state.consumed.toolCalls).toBe(0);
  });

  it('does not report success when the settlement is rejected after execution', async () => {
    const { port, state } = createFakeBudget();
    state.denySettle = 'BUDGET_LEASE_LOST';
    const receipts = fakeReceipts();
    const { executor } = build({ budget: port, receipts });

    const result = await executor.execute(
      { id: 'call-1', name: TOOL, arguments: { value: 'x' } },
      ctx()
    );

    expect(result.isError).toBe(true);
    expect(result.errorCode).toBe('EXECUTION_FENCE_LOST');
    // The receipt is left running so recovery marks it interrupted/uncertain.
    expect(receipts.completions).toHaveLength(0);
  });
});
