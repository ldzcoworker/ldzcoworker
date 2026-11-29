// =============================================================================
// Executor fencing — a stale worker must not run a tool or write a receipt.
// =============================================================================

import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { ToolExecutor } from './executor.js';
import { createOpenBudget } from '../core/budget.fixture.js';
import { ToolRegistry } from './registry.js';
import type { IToolDefinition } from './types.js';
import type { ApprovalPort } from './approval.js';
import type { ReceiptPort } from './receipts.js';
import type { PermissionEngine } from './permissions.js';

function makeTool(handler: (args: Record<string, unknown>) => Promise<{ content: string }>) {
  const tool: IToolDefinition = {
    name: 'filesystem.write',
    version: '1.0.0',
    description: 'write',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    inputSchema: z.object({ path: z.string() }),
    permissions: {
      requiresApproval: false,
      riskLevel: 'write_reversible',
      filesystem: true,
      idempotent: false,
      maxOutputBytes: 1024,
      maxDurationMs: 5_000,
    },
    handler: async (args) => handler(args),
  };
  return tool;
}

function build(overrides: {
  assertOwnership?: () => Promise<boolean>;
  leaseAcquired?: boolean;
  receipts?: Partial<ReceiptPort>;
}) {
  const handler = vi.fn(async () => ({ content: 'ok' }));
  const registry = new ToolRegistry();
  registry.register(makeTool(handler) as unknown as IToolDefinition);

  const begin = vi.fn(async () => ({ receiptId: 'receipt-1', duplicate: undefined }));
  const complete = vi.fn(async () => {});

  const executor = new ToolExecutor({
    budget: createOpenBudget(),
    registry,
    approvals: {
      createOrGetPending: vi.fn(),
      findGrant: vi.fn(),
      claim: vi.fn(async () => ({ ok: true })),
      consume: vi.fn(async () => true),
    } as unknown as ApprovalPort,
    receipts: {
      begin,
      complete,
      ...overrides.receipts,
    } as unknown as ReceiptPort,
    policyFor: async () => ({}),
    permissions: {
      evaluate: () => ({
        allowed: true,
        code: 'ALLOWED',
        requiresApproval: false,
        effectiveMaxOutputBytes: 1024,
        effectiveMaxDurationMs: 5_000,
      }),
    } as unknown as PermissionEngine,
    ...(overrides.assertOwnership ? { assertOwnership: overrides.assertOwnership } : {}),
    ...(overrides.leaseAcquired !== undefined
      ? {
          acquireSideEffectLease: async () => overrides.leaseAcquired as boolean,
          releaseSideEffectLease: async () => {},
        }
      : {}),
  });

  return { executor, handler, begin, complete };
}

const context = {
  taskId: '507f1f77bcf86cd799439011',
  sessionId: '507f1f77bcf86cd799439012',
  organizationId: '507f1f77bcf86cd799439013',
  employeeId: '507f1f77bcf86cd799439014',
  stepNumber: 1,
  allowedTools: ['filesystem.write'],
  executionGeneration: 1,
};

describe('tool executor fencing', () => {
  it('runs the tool when ownership holds', async () => {
    const { executor, handler } = build({ assertOwnership: async () => true });

    const result = await executor.execute(
      { id: 'call-1', name: 'filesystem.write', arguments: { path: 'a.txt' } },
      context
    );

    expect(result.success).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('refuses the tool and writes no receipt when ownership was lost', async () => {
    const { executor, handler, begin } = build({ assertOwnership: async () => false });

    const result = await executor.execute(
      { id: 'call-1', name: 'filesystem.write', arguments: { path: 'a.txt' } },
      context
    );

    expect(result.isError).toBe(true);
    expect(result.errorCode).toBe('EXECUTION_FENCE_LOST');
    expect(handler).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
  });

  it('does not run the handler when the side-effect lease cannot be acquired', async () => {
    const { executor, handler } = build({
      assertOwnership: async () => true,
      leaseAcquired: false,
    });

    const result = await executor.execute(
      { id: 'call-1', name: 'filesystem.write', arguments: { path: 'a.txt' } },
      context
    );

    expect(result.errorCode).toBe('EXECUTION_FENCE_LOST');
    expect(handler).not.toHaveBeenCalled();
  });

  it('skips fencing when the context has no generation (non-worker use)', async () => {
    const probe = vi.fn(async () => false);
    const { executor, handler } = build({ assertOwnership: probe });

    const result = await executor.execute(
      { id: 'call-1', name: 'filesystem.write', arguments: { path: 'a.txt' } },
      { ...context, executionGeneration: undefined }
    );

    expect(result.success).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(probe).not.toHaveBeenCalled();
  });
});
