// =============================================================================
// Tool Registry, Permission Engine & Executor Tests
// =============================================================================

import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { ToolRegistry } from './registry.js';
import { PermissionEngine, type ToolPolicy } from './permissions.js';
import { ToolExecutor } from './executor.js';
import { createOpenBudget } from '../core/budget.fixture.js';
import type { IToolDefinition } from './types.js';
import type { ApprovalPort, ApprovalRequestInput } from './approval.js';
import type { ReceiptPort, ReceiptBeginResult } from './receipts.js';

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

function makeTool(overrides: Partial<IToolDefinition> = {}): IToolDefinition {
  return {
    name: 'test.read',
    version: '1.0.0',
    description: 'A test tool',
    category: 'utility',
    parameters: { type: 'object', properties: {} },
    inputSchema: z.object({ value: z.string().max(100) }).strict(),
    permissions: {
      actions: ['read'],
      riskLevel: 'read',
      requiresApproval: false,
      idempotent: true,
      maxDurationMs: 1_000,
      maxOutputBytes: 1_024,
    },
    enabledByDefault: true,
    handler: async (args) => ({ content: `echo:${(args as { value: string }).value}` }),
    ...overrides,
  };
}

const ORG = 'org-1';
const TASK = 'task-1';
const SESSION = 'session-1';
const EMPLOYEE = 'employee-1';

function ctx(overrides: Partial<Parameters<ToolExecutor['execute']>[1]> = {}) {
  return {
    taskId: TASK,
    sessionId: SESSION,
    organizationId: ORG,
    employeeId: EMPLOYEE,
    stepNumber: 1,
    allowedTools: ['test.read'],
    ...overrides,
  };
}

function fakeApprovals(overrides: Partial<ApprovalPort> = {}): ApprovalPort & {
  created: ApprovalRequestInput[];
} {
  const created: ApprovalRequestInput[] = [];
  return {
    created,
    async createOrGetPending(input) {
      created.push(input);
      return { approvalId: 'approval-1', created: true };
    },
    async findGrant() {
      return null;
    },
    async consume() {},
    ...overrides,
  };
}

function fakeReceipts(): ReceiptPort & { completions: { id: string; status: string }[] } {
  const completions: { id: string; status: string }[] = [];
  let counter = 0;
  return {
    completions,
    async begin(): Promise<ReceiptBeginResult> {
      counter += 1;
      return { receiptId: `receipt-${counter}` };
    },
    async complete(receiptId, completion) {
      completions.push({ id: receiptId, status: completion.status });
    },
  };
}

function makeExecutor(options: {
  registry?: ToolRegistry;
  policy?: ToolPolicy;
  approvals?: ApprovalPort;
  receipts?: ReceiptPort;
} = {}) {
  const registry = options.registry ?? new ToolRegistry();
  if (!options.registry) registry.register(makeTool());

  return {
    registry,
    executor: new ToolExecutor({
      budget: createOpenBudget(),
      registry,
      approvals: options.approvals ?? fakeApprovals(),
      receipts: options.receipts ?? fakeReceipts(),
      policyFor: async () => options.policy ?? {},
    }),
  };
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

describe('ToolRegistry', () => {
  it('registers and resolves a tool', () => {
    const registry = new ToolRegistry();
    registry.register(makeTool());
    expect(registry.getTool('test.read')?.name).toBe('test.read');
  });

  it('rejects duplicate name+version', () => {
    const registry = new ToolRegistry();
    registry.register(makeTool());
    expect(() => registry.register(makeTool())).toThrow(/already registered/);
  });

  it('allows replacing when explicitly requested', () => {
    const registry = new ToolRegistry();
    registry.register(makeTool());
    expect(() => registry.register(makeTool(), { replace: true })).not.toThrow();
  });

  it('resolves the highest version by default', () => {
    const registry = new ToolRegistry();
    registry.register(makeTool({ version: '1.0.0' }));
    registry.register(makeTool({ version: '2.0.0' }));
    expect(registry.getTool('test.read')?.version).toBe('2.0.0');
    expect(registry.getTool('test.read', '1.0.0')?.version).toBe('1.0.0');
  });

  it('unregisters tools', () => {
    const registry = new ToolRegistry();
    registry.register(makeTool());
    expect(registry.unregister('test.read')).toBe(true);
    expect(registry.getTool('test.read')).toBeUndefined();
  });

  it('filters employee tools by allowlist', () => {
    const registry = new ToolRegistry();
    registry.register(makeTool({ name: 'a' }));
    registry.register(makeTool({ name: 'b' }));

    expect(registry.getToolsForEmployee(['a']).map((t) => t.name)).toEqual(['a']);
    expect(registry.getToolsForEmployee([])).toEqual([]);
    expect(registry.getToolsForEmployee(['missing'])).toEqual([]);
  });

  it('excludes globally disabled tools from employee discovery', () => {
    const registry = new ToolRegistry();
    registry.register(makeTool({ name: 'a' }));
    registry.setEnabled('a', false);

    expect(registry.getToolsForEmployee(['a'])).toEqual([]);
    expect(registry.listTools({ enabledOnly: true })).toEqual([]);
  });

  it('validates arguments with the zod schema', () => {
    const registry = new ToolRegistry();
    registry.register(makeTool());

    expect(registry.validateToolArguments('test.read', { value: 'ok' }).ok).toBe(true);

    const invalid = registry.validateToolArguments('test.read', { value: 123 });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.issues?.length).toBeGreaterThan(0);

    const unknown = registry.validateToolArguments('nope', {});
    expect(unknown.ok).toBe(false);
  });

  it('rejects unknown argument keys (strict schemas)', () => {
    const registry = new ToolRegistry();
    registry.register(makeTool());
    expect(registry.validateToolArguments('test.read', { value: 'x', evil: true }).ok).toBe(false);
  });

  it('produces LLM descriptors only for allowed tools', () => {
    const registry = new ToolRegistry();
    registry.register(makeTool({ name: 'a' }));
    registry.register(makeTool({ name: 'b' }));

    const defs = registry.getLlmDefinitions(['b']);
    expect(defs).toHaveLength(1);
    expect(defs[0]!.name).toBe('b');
    expect(defs[0]!.parameters).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Permission engine
// ---------------------------------------------------------------------------

describe('PermissionEngine', () => {
  const engine = new PermissionEngine();
  const tool = makeTool();

  it('allows when the employee allowlist contains the tool', () => {
    const decision = engine.evaluate({ tool, allowedTools: ['test.read'], policy: {} });
    expect(decision.allowed).toBe(true);
  });

  it('denies by default when the employee allowlist is empty', () => {
    const decision = engine.evaluate({ tool, allowedTools: [], policy: {} });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.code).toBe('TOOL_NOT_ALLOWED_FOR_EMPLOYEE');
  });

  it('denies when the organization disabled the tool', () => {
    const decision = engine.evaluate({
      tool,
      allowedTools: ['test.read'],
      policy: { disabledTools: ['test.read'] },
    });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.code).toBe('TOOL_DISABLED');
  });

  it('denies when an organization allowlist exists and excludes the tool', () => {
    const decision = engine.evaluate({
      tool,
      allowedTools: ['test.read'],
      policy: { enabledTools: ['other.tool'] },
    });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.code).toBe('TOOL_NOT_ENABLED');
  });

  it('denies when risk exceeds the organization ceiling', () => {
    const writeTool = makeTool({
      permissions: { ...tool.permissions, riskLevel: 'external_action' },
    });
    const decision = engine.evaluate({
      tool: writeTool,
      allowedTools: ['test.read'],
      policy: { maxRiskLevel: 'read' },
    });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.code).toBe('RISK_EXCEEDED');
  });

  it('requires approval for tools that declare it', () => {
    const guarded = makeTool({ permissions: { ...tool.permissions, requiresApproval: true } });
    const decision = engine.evaluate({ tool: guarded, allowedTools: ['test.read'], policy: {} });
    expect(decision.allowed).toBe(true);
    if (decision.allowed) expect(decision.requiresApproval).toBe(true);
  });

  it('requires approval for external_action even without a flag', () => {
    const ext = makeTool({ permissions: { ...tool.permissions, riskLevel: 'external_action' } });
    const decision = engine.evaluate({ tool: ext, allowedTools: ['test.read'], policy: {} });
    if (decision.allowed) expect(decision.requiresApproval).toBe(true);
  });

  it('honours a custom approval policy list', () => {
    const decision = engine.evaluate({
      tool,
      allowedTools: ['test.read'],
      policy: { requireApprovalForRisks: ['read'] },
    });
    if (decision.allowed) expect(decision.requiresApproval).toBe(true);
  });

  it('enforces domain allowlists with default deny', () => {
    expect(engine.isDomainAllowed('api.example.com', { allowedDomains: ['example.com'] })).toBe(true);
    expect(engine.isDomainAllowed('evil.com', { allowedDomains: ['example.com'] })).toBe(false);
    expect(engine.isDomainAllowed('api.example.com', {})).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Executor
// ---------------------------------------------------------------------------

describe('ToolExecutor', () => {
  it('executes an allowed tool and records a receipt', async () => {
    const receipts = fakeReceipts();
    const { executor } = makeExecutor({ receipts });

    const result = await executor.execute(
      { id: 'call-1', name: 'test.read', arguments: { value: 'hi' } },
      ctx()
    );

    expect(result.isError).toBe(false);
    expect(result.content).toBe('echo:hi');
    expect(receipts.completions[0]?.status).toBe('completed');
  });

  it('rejects unknown tools', async () => {
    const { executor } = makeExecutor();
    const result = await executor.execute({ id: 'c', name: 'ghost.tool', arguments: {} }, ctx());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('UNKNOWN_TOOL');
  });

  it('rejects tools not in the employee allowlist', async () => {
    const { executor } = makeExecutor();
    const result = await executor.execute(
      { id: 'c', name: 'test.read', arguments: { value: 'x' } },
      ctx({ allowedTools: [] })
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('TOOL_NOT_ALLOWED_FOR_EMPLOYEE');
  });

  it('rejects invalid arguments before executing the handler', async () => {
    const handler = vi.fn(async () => ({ content: 'should not run' }));
    const { executor } = makeExecutor();
    const registry = new ToolRegistry();
    registry.register(makeTool({ handler }));
    const ex = new ToolExecutor({
      budget: createOpenBudget(),
      registry,
      approvals: fakeApprovals(),
      receipts: fakeReceipts(),
      policyFor: async () => ({}),
    });

    const result = await ex.execute({ id: 'c', name: 'test.read', arguments: { value: 42 } }, ctx());
    expect(result.isError).toBe(true);
    expect(result.content).toContain('INVALID_ARGUMENTS');
    expect(handler).not.toHaveBeenCalled();
    expect(executor).toBeDefined();
  });

  it('suspends execution when approval is required', async () => {
    const approvals = fakeApprovals();
    const registry = new ToolRegistry();
    const handler = vi.fn(async () => ({ content: 'must not run yet' }));
    registry.register(
      makeTool({ permissions: { ...makeTool().permissions, requiresApproval: true }, handler })
    );

    const executor = new ToolExecutor({
      budget: createOpenBudget(),
      registry,
      approvals,
      receipts: fakeReceipts(),
      policyFor: async () => ({}),
    });

    const result = await executor.execute(
      { id: 'call-9', name: 'test.read', arguments: { value: 'x' } },
      ctx()
    );

    expect(result.status).toBe('approval_required');
    expect(result.isError).toBe(false);
    expect(result.approvalId).toBe('approval-1');
    expect(handler).not.toHaveBeenCalled();
    expect(approvals.created[0]?.toolName).toBe('test.read');
    expect(approvals.created[0]?.toolCallId).toBe('call-9');
  });

  it('executes when an approval grant is present', async () => {
    const registry = new ToolRegistry();
    registry.register(
      makeTool({ permissions: { ...makeTool().permissions, requiresApproval: true } })
    );
    const executor = new ToolExecutor({
      budget: createOpenBudget(),
      registry,
      approvals: fakeApprovals(),
      receipts: fakeReceipts(),
      policyFor: async () => ({}),
    });

    const result = await executor.execute(
      { id: 'c', name: 'test.read', arguments: { value: 'x' } },
      ctx({ approvalGrantId: 'approval-1' })
    );

    expect(result.isError).toBe(false);
    expect(result.status).toBe('ok');
  });

  it('replays a completed receipt instead of re-executing', async () => {
    const registry = new ToolRegistry();
    const handler = vi.fn(async () => ({ content: 'fresh' }));
    registry.register(makeTool({ handler }));

    const receipts: ReceiptPort = {
      async begin() {
        return { receiptId: 'r1', duplicate: { status: 'completed', content: 'cached-result' } };
      },
      async complete() {},
    };

    const executor = new ToolExecutor({
      budget: createOpenBudget(),
      registry,
      approvals: fakeApprovals(),
      receipts,
      policyFor: async () => ({}),
    });

    const result = await executor.execute(
      { id: 'c', name: 'test.read', arguments: { value: 'x' } },
      ctx()
    );

    expect(result.content).toBe('cached-result');
    expect(handler).not.toHaveBeenCalled();
  });

  it('blocks a duplicate in-flight execution', async () => {
    const registry = new ToolRegistry();
    registry.register(makeTool());
    const executor = new ToolExecutor({
      budget: createOpenBudget(),
      registry,
      approvals: fakeApprovals(),
      receipts: {
        async begin() {
          return { receiptId: 'r1', duplicate: { status: 'in_flight' } };
        },
        async complete() {},
      },
      policyFor: async () => ({}),
    });

    const result = await executor.execute(
      { id: 'c', name: 'test.read', arguments: { value: 'x' } },
      ctx()
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('DUPLICATE_IN_FLIGHT');
  });

  it('refuses to auto-retry a non-idempotent tool', async () => {
    const registry = new ToolRegistry();
    registry.register(
      makeTool({ permissions: { ...makeTool().permissions, idempotent: false } })
    );
    const executor = new ToolExecutor({
      budget: createOpenBudget(),
      registry,
      approvals: fakeApprovals(),
      receipts: {
        async begin() {
          return { receiptId: 'r1', duplicate: { status: 'interrupted' } };
        },
        async complete() {},
      },
      policyFor: async () => ({}),
    });

    const result = await executor.execute(
      { id: 'c', name: 'test.read', arguments: { value: 'x' } },
      ctx()
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('NON_IDEMPOTENT_RETRY_BLOCKED');
  });

  it('allows a safe retry for idempotent tools', async () => {
    const registry = new ToolRegistry();
    registry.register(makeTool());
    const executor = new ToolExecutor({
      budget: createOpenBudget(),
      registry,
      approvals: fakeApprovals(),
      receipts: {
        async begin() {
          return { receiptId: 'r1', duplicate: { status: 'failed' } };
        },
        async complete() {},
      },
      policyFor: async () => ({}),
    });

    const result = await executor.execute(
      { id: 'c', name: 'test.read', arguments: { value: 'x' } },
      ctx()
    );
    expect(result.isError).toBe(false);
  });

  it('enforces the tool timeout', async () => {
    const registry = new ToolRegistry();
    registry.register(
      makeTool({
        permissions: { ...makeTool().permissions, maxDurationMs: 50 },
        handler: () => new Promise((resolve) => setTimeout(() => resolve({ content: 'late' }), 500)),
      })
    );

    const executor = new ToolExecutor({
      budget: createOpenBudget(),
      registry,
      approvals: fakeApprovals(),
      receipts: fakeReceipts(),
      policyFor: async () => ({}),
    });

    const result = await executor.execute(
      { id: 'c', name: 'test.read', arguments: { value: 'x' } },
      ctx()
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('TOOL_TIMEOUT');
  });

  it('respects cancellation', async () => {
    const controller = new AbortController();
    const registry = new ToolRegistry();
    registry.register(
      makeTool({
        handler: () => new Promise((resolve) => setTimeout(() => resolve({ content: 'late' }), 500)),
      })
    );
    const executor = new ToolExecutor({
      budget: createOpenBudget(),
      registry,
      approvals: fakeApprovals(),
      receipts: fakeReceipts(),
      policyFor: async () => ({}),
    });

    const promise = executor.execute(
      { id: 'c', name: 'test.read', arguments: { value: 'x' } },
      ctx({ signal: controller.signal })
    );
    controller.abort();
    const result = await promise;

    expect(result.isError).toBe(true);
    expect(result.content).toContain('TOOL_CANCELLED');
  });

  it('truncates oversized output', async () => {
    const registry = new ToolRegistry();
    registry.register(
      makeTool({
        permissions: { ...makeTool().permissions, maxOutputBytes: 64 },
        handler: async () => ({ content: 'x'.repeat(10_000) }),
      })
    );
    const executor = new ToolExecutor({
      budget: createOpenBudget(),
      registry,
      approvals: fakeApprovals(),
      receipts: fakeReceipts(),
      policyFor: async () => ({}),
    });

    const result = await executor.execute(
      { id: 'c', name: 'test.read', arguments: { value: 'x' } },
      ctx()
    );
    expect(result.content.length).toBeLessThan(500);
    expect(result.content).toContain('truncated');
  });

  it('returns structured errors from failing handlers', async () => {
    const registry = new ToolRegistry();
    registry.register(
      makeTool({ handler: async () => ({ content: 'bad input', isError: true }) })
    );
    const executor = new ToolExecutor({
      budget: createOpenBudget(),
      registry,
      approvals: fakeApprovals(),
      receipts: fakeReceipts(),
      policyFor: async () => ({}),
    });

    const result = await executor.execute(
      { id: 'c', name: 'test.read', arguments: { value: 'x' } },
      ctx()
    );
    expect(result.isError).toBe(true);
    expect(result.status).toBe('error');
  });

  it('never exposes the organization policy to unauthorized organizations', async () => {
    const policyFor = vi.fn(async (orgId: string) =>
      orgId === ORG ? { disabledTools: [] } : { disabledTools: ['test.read'] }
    );
    const registry = new ToolRegistry();
    registry.register(makeTool());
    const executor = new ToolExecutor({
      budget: createOpenBudget(),
      registry,
      approvals: fakeApprovals(),
      receipts: fakeReceipts(),
      policyFor,
    });

    const denied = await executor.execute(
      { id: 'c', name: 'test.read', arguments: { value: 'x' } },
      ctx({ organizationId: 'other-org' })
    );
    expect(denied.isError).toBe(true);
    expect(policyFor).toHaveBeenCalledWith('other-org');
  });
});
