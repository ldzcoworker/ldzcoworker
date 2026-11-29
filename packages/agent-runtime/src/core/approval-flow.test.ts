// =============================================================================
// Approval Suspend / Resume Flow — Runtime Manager Integration
// =============================================================================

import { describe, it, expect, vi } from 'vitest';
import { AgentRuntimeManager } from './runtime-manager.js';
import type {
  SessionRecord,
  TaskSnapshot,
  EmployeeSnapshot,
  PersistedMessage,
  ApprovalPort,
} from '../index.js';
import type { IToolExecutor } from './tool-executor.interface.js';
import { createOpenBudget } from './budget.fixture.js';
import type { ILLMProvider } from '../interfaces/llm-provider.interface.js';

const ORG = '507f1f77bcf86cd799439012';
const TASK = '507f1f77bcf86cd799439021';
const EMP = '507f1f77bcf86cd799439011';
const SESSION = 'sess-suspended';

function employee(overrides: Partial<EmployeeSnapshot> = {}): EmployeeSnapshot {
  return {
    id: EMP,
    organizationId: ORG,
    name: 'Writer',
    systemPrompt: 'You write files.',
    providerType: 'deepseek',
    modelName: 'deepseek-chat',
    temperature: 0.2,
    maxTokens: 500,
    allowedTools: ['filesystem.write'],
    maxSteps: 5,
    timeoutSeconds: 30,
    maxCostUsd: 1,
    version: 1,
    status: 'active',
    ...overrides,
  };
}

function build(opts: {
  executor: IToolExecutor;
  approvals?: ApprovalPort;
  suspendedSession?: SessionRecord | null;
  history?: PersistedMessage[];
}) {
  const calls = {
    reactivated: false,
    suspended: false,
    waitingForInput: false,
    completed: false,
    failed: false,
    consumed: [] as string[],
    appended: [] as PersistedMessage[],
  };

  const task: TaskSnapshot = {
    id: TASK,
    organizationId: ORG,
    assignedEmployeeId: EMP,
    title: 'Write report',
    description: 'Write the report file.',
    input: {},
    status: 'queued',
    priority: 'normal',
  };

  const sessions: SessionRecord[] = opts.suspendedSession ? [opts.suspendedSession] : [];

  const provider: ILLMProvider = {
    providerId: 'fake',
    chatCompletion: async () => ({
      id: 'r1',
      content: 'Report written.',
      toolCalls: [],
      finishReason: 'stop',
      usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
      model: 'deepseek-chat',
    }),
    // eslint-disable-next-line require-yield
    async *chatCompletionStream() {
      throw new Error('unused');
    },
    testConnection: async () => ({ success: true, latencyMs: 1 }),
    listModels: async () => [],
  };

  const manager = new AgentRuntimeManager({
    ports: {
      tasks: {
        async loadTask() {
          return task;
        },
        async claimForExecution() {
          return { ...task, status: 'running' };
        },
        async markCompleted() {
          calls.completed = true;
        },
        async markFailed() {
          calls.failed = true;
        },
        async markCancelled() {},
        async markWaitingForInput() {
          calls.waitingForInput = true;
        },
        async isCancelRequested() {
          return false;
        },
        async recordEvent() {},
      },
      employees: {
        async loadEmployee() {
          return employee();
        },
      },
      providers: {
        async resolve() {
          return { apiKey: 'sk-test' };
        },
      },
      sessions: {
        async findActiveByTask() {
          return null;
        },
        async findSuspendedByTask() {
          return opts.suspendedSession ?? null;
        },
        async create(input) {
          return {
            id: 'sess-new',
            ...input,
            status: 'active' as const,
            currentStep: 0,
            startedAt: new Date(),
            lastActivityAt: new Date(),
          };
        },
        async reactivate() {
          calls.reactivated = true;
        },
        async update() {},
        async markSuspended() {
          calls.suspended = true;
        },
        async markTerminal() {},
        async listStale() {
          return [];
        },
      },
      messages: {
        async append(message) {
          calls.appended.push(message);
        },
        async listBySession() {
          return (opts.history ?? []).map((m) => ({
            role: m.role,
            content: m.content,
            ...(m.toolCalls ? { toolCalls: m.toolCalls } : {}),
            ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
            ...(m.name ? { name: m.name } : {}),
          }));
        },
      },
      steps: { async record() {} },
      ...(opts.approvals ? { approvals: opts.approvals } : {}),
    },
    createProvider: () => provider,
    budget: createOpenBudget(),
    tools: [],
    executor: opts.executor,
  });

  return { manager, calls, sessions };
}

describe('Approval suspend flow', () => {
  it('suspends the task without failing it when approval is required', async () => {
    const executor: IToolExecutor = {
      async execute() {
        return {
          success: false,
          isError: false,
          status: 'approval_required',
          approvalId: 'approval-1',
          content: '{"code":"APPROVAL_REQUIRED"}',
          durationMs: 1,
        };
      },
      isToolAvailable: () => true,
    };

    // Provider asks for the guarded tool.
    const { manager, calls } = build({ executor });
    // Replace the provider indirectly: simplest is to assert the suspend path via
    // a tool-call response. We re-create the manager with a tool-calling provider.
    const toolCalling = new AgentRuntimeManager({
      ports: (manager as any)['deps'].ports,
      createProvider: () => ({
        providerId: 'fake',
        chatCompletion: async () => ({
          id: 'r',
          content: null,
          toolCalls: [
            { id: 'call-1', name: 'filesystem.write', arguments: { path: 'a.txt', content: 'x' } },
          ],
          finishReason: 'tool_calls' as const,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          model: 'deepseek-chat',
        }),
        // eslint-disable-next-line require-yield
        async *chatCompletionStream() {
          throw new Error('unused');
        },
        testConnection: async () => ({ success: true, latencyMs: 1 }),
        listModels: async () => [],
      }),
      tools: [],
      executor,
      budget: createOpenBudget(),
    });

    const outcome = await toolCalling.executeTask({ taskId: TASK, organizationId: ORG });

    expect(outcome.status).toBe('suspended');
    expect(outcome.approvalId).toBe('approval-1');
    expect(calls.waitingForInput).toBe(true);
    expect(calls.suspended).toBe(true);
    expect(calls.completed).toBe(false);
    expect(calls.failed).toBe(false);
  });
});

describe('Approval resume flow', () => {
  const suspendedSession: SessionRecord = {
    id: SESSION,
    taskId: TASK,
    organizationId: ORG,
    employeeId: EMP,
    employeeVersion: 1,
    status: 'suspended',
    currentStep: 1,
    startedAt: new Date(),
    lastActivityAt: new Date(),
  };

  const history: PersistedMessage[] = [
    {
      sessionId: SESSION,
      taskId: TASK,
      organizationId: ORG,
      role: 'assistant',
      content: null,
      toolCalls: [
        { id: 'call-1', name: 'filesystem.write', arguments: { path: 'a.txt', content: 'x' } },
      ],
      step: 1,
    },
  ];

  it('executes the approved tool and completes the task', async () => {
    const executed: string[] = [];
    const executor: IToolExecutor = {
      async execute(call, ctx) {
        executed.push(call.name);
        expect(ctx.approvalGrantId).toBe('approval-1');
        return { success: true, content: '{"written":"a.txt"}', isError: false, durationMs: 1, status: 'ok' };
      },
      isToolAvailable: () => true,
    };

    const approvals: ApprovalPort = {
      async createOrGetPending() {
        return { approvalId: 'approval-1', created: false };
      },
      async findGrant() {
        return {
          approvalId: 'approval-1',
          toolName: 'filesystem.write',
          arguments: { path: 'a.txt', content: 'x' },
          toolCallId: 'call-1',
        };
      },
      async claim() {
        return { ok: true };
      },
      async consume(id: string) {
        consumed.push(id);
        return true;
      },
    };
    const consumed: string[] = [];

    const { manager, calls } = build({
      executor,
      approvals,
      suspendedSession,
      history,
    });

    const outcome = await manager.executeTask({ taskId: TASK, organizationId: ORG });

    expect(outcome.status).toBe('completed');
    expect(calls.reactivated).toBe(true);
    expect(executed).toEqual(['filesystem.write']);
    expect(consumed).toEqual(['approval-1']);
    expect(calls.appended.some((m) => m.role === 'tool' && m.toolCallId === 'call-1')).toBe(true);
    expect(calls.completed).toBe(true);
  });

  it('does not consume or fail the task when the grant execution is fenced out', async () => {
    const consume = vi.fn(async () => true);
    const executor: IToolExecutor = {
      async execute() {
        return {
          success: false,
          isError: true,
          errorCode: 'EXECUTION_FENCE_LOST',
          content: 'ownership lost',
          durationMs: 1,
          status: 'error',
        };
      },
      isToolAvailable: () => true,
    };

    const approvals: ApprovalPort = {
      async createOrGetPending() {
        return { approvalId: 'approval-1', created: false };
      },
      async findGrant() {
        return {
          approvalId: 'approval-1',
          toolName: 'filesystem.write',
          arguments: { path: 'a.txt', content: 'x' },
          toolCallId: 'call-1',
        };
      },
      async claim() {
        return { ok: true };
      },
      consume,
    };

    const { manager, calls } = build({
      executor,
      approvals,
      suspendedSession,
      history,
    });

    const outcome = await manager.executeTask({ taskId: TASK, organizationId: ORG });

    expect(outcome.status).toBe('failed');
    expect(outcome.error).toContain('EXECUTION_FENCE_LOST');
    expect(consume).not.toHaveBeenCalled();
    // The new owner is responsible for the task: no terminal write here.
    expect(calls.failed).toBe(false);
    expect(calls.completed).toBe(false);
  });

  it('does not consume a grant when the approved execution is budget-blocked', async () => {
    const consume = vi.fn(async () => true);
    const executor: IToolExecutor = {
      async execute() {
        return {
          success: false,
          isError: true,
          status: 'budget_exhausted',
          errorCode: 'MAX_TOOL_CALLS_EXCEEDED',
          content: '{"code":"MAX_TOOL_CALLS_EXCEEDED"}',
          durationMs: 1,
        };
      },
      isToolAvailable: () => true,
    };

    const approvals: ApprovalPort = {
      async createOrGetPending() {
        return { approvalId: 'approval-1', created: false };
      },
      async findGrant() {
        return {
          approvalId: 'approval-1',
          toolName: 'filesystem.write',
          arguments: { path: 'a.txt', content: 'x' },
          toolCallId: 'call-1',
        };
      },
      async claim() {
        return { ok: true };
      },
      consume,
    };

    const { manager, calls } = build({
      executor,
      approvals,
      suspendedSession,
      history,
    });

    const outcome = await manager.executeTask({ taskId: TASK, organizationId: ORG });

    expect(outcome.status).toBe('failed');
    expect(outcome.budgetStopReason).toBe('MAX_TOOL_CALLS_EXCEEDED');
    expect(outcome.error).toContain('MAX_TOOL_CALLS_EXCEEDED');
    // The approval survives: nothing ran, so nothing may be consumed.
    expect(consume).not.toHaveBeenCalled();
    expect(calls.failed).toBe(true);
  });

  it('does not consume a grant when none is approved', async () => {
    const executor: IToolExecutor = {
      async execute() {
        throw new Error('should not execute');
      },
      isToolAvailable: () => true,
    };
    const approvals: ApprovalPort = {
      async createOrGetPending() {
        return { approvalId: 'a', created: false };
      },
      async findGrant() {
        return null;
      },
      async claim() {
        throw new Error('should not claim');
      },
      async consume() {
        throw new Error('should not consume');
      },
    };

    const { manager, calls } = build({
      executor,
      approvals,
      suspendedSession,
      history,
    });

    const outcome = await manager.executeTask({ taskId: TASK, organizationId: ORG });
    // No grant => the loop continues straight from the persisted history.
    expect(outcome.status).toBe('completed');
    expect(calls.completed).toBe(true);
  });
});
