// =============================================================================
// Agent Runtime Manager Tests — Lifecycle, Duplicates, Isolation, Recovery
// =============================================================================

import { describe, it, expect, beforeEach } from 'vitest';
import { AgentRuntimeManager } from './runtime-manager.js';
import { createOpenBudget } from './budget.fixture.js';
import type {
  CheckpointCommitInput,
  CheckpointCommitResult,
  CheckpointResumeState,
  RuntimeCheckpointPort,
} from './checkpoint-port.js';
import type {
  TaskLifecyclePort,
  EmployeePort,
  ProviderCredentialPort,
  SessionPort,
  MessagePort,
  StepPort,
  TaskSnapshot,
  EmployeeSnapshot,
  SessionRecord,
  PersistedMessage,
  PersistedStep,
} from './ports.js';
import type { ILLMProvider } from '../interfaces/llm-provider.interface.js';
import type { ChatCompletionResponse } from '../interfaces/llm-response.interface.js';
import type { LLMMessage } from '../interfaces/llm-message.interface.js';
import type { IToolExecutor } from './tool-executor.interface.js';

// ---------------------------------------------------------------------------
// In-memory port implementation
// ---------------------------------------------------------------------------

interface Harness {
  manager: AgentRuntimeManager;
  tasks: TaskSnapshot[];
  employees: EmployeeSnapshot[];
  sessions: SessionRecord[];
  messages: PersistedMessage[];
  steps: PersistedStep[];
  failures: { taskId: string; error: string }[];
  completed: { taskId: string; output: string }[];
  cancelled: string[];
  events: string[];
  credentialsResolved: number;
  providerMessages: LLMMessage[][];
  setTaskStatus(id: string, status: string): void;
  seedActiveSession(taskId: string): Promise<SessionRecord>;
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function employee(overrides: Partial<EmployeeSnapshot> = {}): EmployeeSnapshot {
  return {
    id: '507f1f77bcf86cd799439011',
    organizationId: '507f1f77bcf86cd799439012',
    name: 'Sarah',
    systemPrompt: 'You are a researcher.',
    providerType: 'deepseek',
    modelName: 'deepseek-chat',
    temperature: 0.5,
    maxTokens: 1000,
    allowedTools: [],
    maxSteps: 5,
    timeoutSeconds: 60,
    maxCostUsd: 1,
    version: 3,
    status: 'active',
    ...overrides,
  };
}

function task(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return {
    id: '507f1f77bcf86cd799439021',
    organizationId: '507f1f77bcf86cd799439012',
    assignedEmployeeId: '507f1f77bcf86cd799439011',
    title: 'Research niches',
    description: 'Find 10 niches.',
    input: { market: 'US' },
    status: 'queued',
    priority: 'normal',
    ...overrides,
  };
}

function finalAnswer(content = 'All done'): ChatCompletionResponse {
  return {
    id: 'r1',
    content,
    toolCalls: [],
    finishReason: 'stop',
    usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    model: 'deepseek-chat',
  };
}

/** A turn that requests one tool, so the loop performs a second (tool) step. */
function toolCallingAnswer(): ChatCompletionResponse {
  return {
    id: 'r2',
    content: null,
    toolCalls: [{ id: 'call-1', name: 'web_search', arguments: {} }],
    finishReason: 'tool_calls',
    usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    model: 'deepseek-chat',
  };
}

/** A permissive tool executor that succeeds for any call. */
function okExecutor(): IToolExecutor {
  return {
    async execute() {
      return { success: true, content: 'tool ok', isError: false, durationMs: 1, status: 'ok' };
    },
    isToolAvailable: () => true,
  };
}

function buildHarness(opts: {
  task?: Partial<TaskSnapshot>;
  employee?: Partial<EmployeeSnapshot> | null;
  providerMissing?: boolean;
  existingSession?: boolean;
  response?: ChatCompletionResponse;
  claimable?: boolean;
  cancelRequested?: boolean;
  waitFor?: Promise<void>;
  checkpoints?: RuntimeCheckpointPort;
  responses?: ChatCompletionResponse[];
  executor?: IToolExecutor;
  /** Model name to serve when a specific agent version is requested (pinning). */
  pinnedModelByVersion?: Record<number, string>;
  /** Adoption target: an existing session id + checkpoint version. */
  adoptSessionId?: string;
} = {}): Harness {
  const tasks: TaskSnapshot[] = [task(opts.task)];
  const employees: EmployeeSnapshot[] =
    opts.employee === null ? [] : [employee(opts.employee ?? {})];
  const sessions: SessionRecord[] = [];
  const messages: PersistedMessage[] = [];
  const steps: PersistedStep[] = [];
  const failures: { taskId: string; error: string }[] = [];
  const completed: { taskId: string; output: string }[] = [];
  const cancelled: string[] = [];
  const events: string[] = [];
  const state = {
    credentialsResolved: 0,
    claimable: opts.claimable ?? true,
    cancelRequested: opts.cancelRequested ?? false,
    providerMessages: [] as LLMMessage[][],
    providerCalls: 0,
    models: [] as string[],
    requestedVersions: [] as Array<number | undefined>,
  };

  if (opts.existingSession) {
    sessions.push({
      id: 'sess-existing',
      taskId: tasks[0]!.id,
      organizationId: tasks[0]!.organizationId,
      employeeId: '507f1f77bcf86cd799439011',
      employeeVersion: 1,
      status: 'active',
      currentStep: 0,
      startedAt: new Date(),
      lastActivityAt: new Date(),
    });
  }

  const taskPort: TaskLifecyclePort = {
    async loadTask(id, orgId) {
      return tasks.find((t) => t.id === id && t.organizationId === orgId) ?? null;
    },
    async claimForExecution(id, orgId) {
      const t = tasks.find((x) => x.id === id && x.organizationId === orgId);
      if (!t || !state.claimable) return null;
      t.status = 'running';
      return t;
    },
    async markCompleted(id, _orgId, result) {
      completed.push({ taskId: id, output: result.output });
      const t = tasks.find((x) => x.id === id);
      if (t) t.status = 'completed';
    },
    async markFailed(id, _orgId, error) {
      failures.push({ taskId: id, error });
      const t = tasks.find((x) => x.id === id);
      if (t) t.status = 'failed';
    },
    async markCancelled(id) {
      cancelled.push(id);
    },
    async markWaitingForInput() {},
    async isCancelRequested() {
      return state.cancelRequested;
    },
    async recordEvent(_id, _orgId, eventType) {
      events.push(eventType);
    },
  };

  const employeePort: EmployeePort = {
    async loadEmployee(id, orgId, version) {
      state.requestedVersions.push(version);
      const base = employees.find((e) => e.id === id && e.organizationId === orgId) ?? null;
      if (!base) return null;
      const pinnedModel = version !== undefined ? opts.pinnedModelByVersion?.[version] : undefined;
      return pinnedModel ? { ...base, version, modelName: pinnedModel } : base;
    },
  };

  const providerPort: ProviderCredentialPort = {
    async resolve(orgId, providerType) {
      state.credentialsResolved += 1;
      if (opts.providerMissing) return null;
      if (orgId !== tasks[0]!.organizationId) return null;
      if (providerType !== 'deepseek') return null;
      return { apiKey: 'sk-test', baseUrl: 'https://example.invalid', defaultModel: 'deepseek-chat' };
    },
  };

  let sessionCounter = 0;
  const sessionPort: SessionPort = {
    async getById(sessionId) {
      return sessions.find((s) => s.id === sessionId) ?? null;
    },
    async findActiveByTask(taskId) {
      return sessions.find((s) => s.taskId === taskId && s.status === 'active') ?? null;
    },
    async findSuspendedByTask(taskId) {
      return sessions.find((s) => s.taskId === taskId && s.status === 'suspended') ?? null;
    },
    async create(input) {
      sessionCounter += 1;
      const record: SessionRecord = {
        id: `sess-${sessionCounter}`,
        taskId: input.taskId,
        organizationId: input.organizationId,
        employeeId: input.employeeId,
        employeeVersion: input.employeeVersion,
        status: 'active',
        currentStep: 0,
        startedAt: new Date(),
        lastActivityAt: new Date(),
      };
      sessions.push(record);
      return record;
    },
    async reactivate(sessionId) {
      const s = sessions.find((x) => x.id === sessionId);
      if (s) s.status = 'active';
    },
    async update(sessionId, patch) {
      const s = sessions.find((x) => x.id === sessionId);
      if (s && patch.currentStep !== undefined) s.currentStep = patch.currentStep;
    },
    async markSuspended(sessionId) {
      const s = sessions.find((x) => x.id === sessionId);
      if (s) s.status = 'suspended';
    },
    async markTerminal(sessionId, status) {
      const s = sessions.find((x) => x.id === sessionId);
      if (s) s.status = status as SessionRecord['status'];
    },
    async listStale() {
      return sessions.filter((s) => s.status === 'active');
    },
  };

  const messagePort: MessagePort = {
    async append(message) {
      messages.push(message);
    },
    async listBySession(sessionId) {
      return messages
        .filter((m) => m.sessionId === sessionId)
        .map((m) => ({
          role: m.role,
          content: m.content,
          ...(m.toolCalls ? { toolCalls: m.toolCalls } : {}),
          ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
          ...(m.name ? { name: m.name } : {}),
        }));
    },
  };

  const stepPort: StepPort = {
    async record(step) {
      steps.push(step);
    },
  };

  const provider: ILLMProvider = {
    providerId: 'fake-deepseek',
    chatCompletion: async (request) => {
      state.providerMessages.push(request.messages);
      state.models.push(request.model);
      if (opts.waitFor) await opts.waitFor;
      const scripted = opts.responses?.[state.providerCalls];
      state.providerCalls += 1;
      if (scripted) return scripted;
      return opts.response ?? finalAnswer();
    },
    // eslint-disable-next-line require-yield
    async *chatCompletionStream() {
      throw new Error('not used');
    },
    testConnection: async () => ({ success: true, latencyMs: 1 }),
    listModels: async () => ['deepseek-chat'],
  };

  const manager = new AgentRuntimeManager({
    ports: {
      tasks: taskPort,
      employees: employeePort,
      providers: providerPort,
      sessions: sessionPort,
      messages: messagePort,
      steps: stepPort,
    },
    createProvider: () => provider,
    budget: createOpenBudget(),
    ...(opts.checkpoints ? { checkpoints: opts.checkpoints } : {}),
    tools: [],
    ...(opts.executor ? { executor: opts.executor } : {}),
    costEstimator: () => 0.001,
    cancelPollMs: 10_000, // disable polling noise in tests
  });

  return {
    manager,
    tasks,
    employees,
    sessions,
    messages,
    steps,
    failures,
    completed,
    cancelled,
    events,
    get credentialsResolved() {
      return state.credentialsResolved;
    },
    get providerMessages() {
      return state.providerMessages;
    },
    get models() {
      return state.models;
    },
    get requestedVersions() {
      return state.requestedVersions;
    },
    setTaskStatus(id, status) {
      const t = tasks.find((x) => x.id === id);
      if (t) t.status = status;
    },
    async seedActiveSession(taskId: string) {
      return sessionPort.create({
        taskId,
        organizationId: tasks[0]!.organizationId,
        employeeId: '507f1f77bcf86cd799439011',
        employeeVersion: 1,
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('AgentRuntimeManager — happy path', () => {
  let h: Harness;
  beforeEach(() => {
    h = buildHarness();
  });

  it('executes a queued task to completion', async () => {
    const outcome = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(outcome.status).toBe('completed');
    expect(outcome.output).toBe('All done');
    expect(outcome.stepsUsed).toBe(1);
    expect(outcome.usage.totalTokens).toBe(30);
    expect(h.completed).toHaveLength(1);
    expect(h.sessions[0]!.status).toBe('completed');
  });

  it('persists the final assistant message', async () => {
    await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(h.messages.some((m) => m.role === 'assistant' && m.content === 'All done')).toBe(true);
  });

  it('records execution steps', async () => {
    await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(h.steps.length).toBeGreaterThan(0);
    expect(h.steps[0]!.stepType).toBe('llm');
    expect(h.steps[0]!.status).toBe('completed');
  });

  it('records task lifecycle events', async () => {
    await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });
    expect(h.events).toContain('task.started');
  });

  it('snapshots the employee version on the session', async () => {
    await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });
    expect(h.sessions[0]!.employeeVersion).toBe(3);
  });
});

describe('AgentRuntimeManager — duplicate prevention', () => {
  it('skips when the task was already claimed', async () => {
    const h = buildHarness({ claimable: false });
    const outcome = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(outcome.status).toBe('skipped');
    expect(h.sessions).toHaveLength(0);
  });

  it('skips when an active session already exists', async () => {
    const h = buildHarness({ existingSession: true });
    const outcome = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(outcome.status).toBe('skipped');
    expect(h.failures[0]!.error).toContain('Duplicate execution');
  });

  it('rejects a second concurrent execution in the same process', async () => {
    const gate = deferred();
    const h = buildHarness({ waitFor: gate.promise });

    const first = h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });
    // Let the first execution reach the active-execution registration.
    await new Promise((r) => setTimeout(r, 20));

    const second = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    gate.release();
    await first;

    expect(second.status).toBe('skipped');
  });
});

describe('AgentRuntimeManager — failure paths', () => {
  it('fails when the task has no assigned employee', async () => {
    const h = buildHarness({ task: { assignedEmployeeId: undefined } });
    const outcome = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(outcome.status).toBe('failed');
    expect(h.failures[0]!.error).toContain('no assigned employee');
  });

  it('fails when the employee belongs to another organization', async () => {
    const h = buildHarness({ employee: { organizationId: '507f1f77bcf86cd799439999' } });
    const outcome = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(outcome.status).toBe('failed');
    expect(h.failures[0]!.error).toContain('employee not found');
  });

  it('fails when the employee is not active', async () => {
    const h = buildHarness({ employee: { status: 'paused' } });
    const outcome = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(outcome.status).toBe('failed');
    expect(h.failures[0]!.error).toContain('not active');
  });

  it('fails when no provider is configured', async () => {
    const h = buildHarness({ providerMissing: true });
    const outcome = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(outcome.status).toBe('failed');
    expect(h.failures[0]!.error).toContain('provider');
  });

  it('fails when the task is not found in the organization', async () => {
    const h = buildHarness();
    const outcome = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: '507f1f77bcf86cd799439999',
    });

    expect(outcome.status).toBe('failed');
    // No credentials may be resolved for a task outside the caller's org.
    expect(h.credentialsResolved).toBe(0);
  });

  it('marks the task failed when a limit is reached', async () => {
    const h = buildHarness({ employee: { maxSteps: 1 } });
    // Provider keeps requesting tools so the loop advances past maxSteps
    const toolLoopProvider = {
      providerId: 'fake',
      chatCompletion: async () => ({
        id: 'r',
        content: null,
        toolCalls: [{ id: 'c', name: 'web_search', arguments: {} }],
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
    };

    const manager = new AgentRuntimeManager({
      ports: {
        tasks: {
          async loadTask() {
            return h.tasks[0]!;
          },
          async claimForExecution() {
            return { ...h.tasks[0]!, status: 'running' };
          },
          async markCompleted() {},
          async markFailed(id, _o, error) {
            h.failures.push({ taskId: id, error });
          },
          async markCancelled() {},
          async markWaitingForInput() {},
          async isCancelRequested() {
            return false;
          },
          async recordEvent() {},
        },
        employees: {
          async loadEmployee() {
            return employee({ maxSteps: 1 });
          },
        },
        providers: {
          async resolve() {
            return { apiKey: 'k' };
          },
        },
        sessions: {
          async findActiveByTask() {
            return null;
          },
          async findSuspendedByTask() {
            return null;
          },
          async create(input) {
            return {
              id: 's1',
              ...input,
              status: 'active' as const,
              currentStep: 0,
              startedAt: new Date(),
              lastActivityAt: new Date(),
            };
          },
          async reactivate() {},
          async update() {},
          async markSuspended() {},
          async markTerminal() {},
          async listStale() {
            return [];
          },
        },
        messages: {
          async append() {},
          async listBySession() {
            return [];
          },
        },
        steps: { async record() {} },
      },
      createProvider: () => toolLoopProvider,
      budget: createOpenBudget(),
    });

    const outcome = await manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(outcome.status).toBe('limit_reached');
    expect(h.failures[0]!.error).toContain('limit');
  });
});

describe('AgentRuntimeManager — cancellation', () => {
  it('does not start when cancellation was already requested', async () => {
    const h = buildHarness({ cancelRequested: true });
    const outcome = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(outcome.status).toBe('cancelled');
    expect(h.sessions).toHaveLength(0);
  });

  it('is not active after completion', async () => {
    const h = buildHarness();
    await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });
    expect(h.manager.isActive(h.tasks[0]!.id)).toBe(false);
    expect(h.manager.activeCount).toBe(0);
  });

  it('returns false when cancelling an unknown task', () => {
    const h = buildHarness();
    expect(h.manager.cancel('does-not-exist')).toBe(false);
  });
});

describe('AgentRuntimeManager — recovery', () => {
  it('marks stale sessions and tasks failed', async () => {
    const h = buildHarness();
    const session = await h.seedActiveSession(h.tasks[0]!.id);
    // Simulate a crash: session stays active, task stays running
    h.setTaskStatus(h.tasks[0]!.id, 'running');

    const { recovered } = await h.manager.recoverInterrupted();

    expect(recovered).toBe(1);
    const stored = h.sessions.find((s) => s.id === session.id)!;
    expect(stored.status).toBe('failed');
    expect(h.failures[0]!.error).toContain('interrupted');
  });

  it('is idempotent — a second recovery pass finds nothing', async () => {
    const h = buildHarness();
    await h.seedActiveSession(h.tasks[0]!.id);

    const first = await h.manager.recoverInterrupted();
    const second = await h.manager.recoverInterrupted();

    expect(first.recovered).toBe(1);
    expect(second.recovered).toBe(0);
  });
});

describe('AgentRuntimeManager — checkpoint commits (P29-3g.2)', () => {
  function fakeCheckpoints(options: {
    resume?: CheckpointResumeState;
    failCommits?: CheckpointCommitResult;
  } = {}) {
    const commits: CheckpointCommitInput[] = [];
    let version = 0;
    const port: RuntimeCheckpointPort = {
      async commit(input) {
        commits.push(input);
        if (options.failCommits) return options.failCommits;
        version += 1;
        return { ok: true, version, checkpointId: `cp-${version}` };
      },
      async getResumeState() {
        return options.resume ?? { adoptable: false, reason: 'NONE' };
      },
    };
    return { port, commits, get version() { return version; } };
  }

  it('commits committed progress after the persisted LLM step and completes it', async () => {
    const checkpoints = fakeCheckpoints();
    const h = buildHarness({
      checkpoints: checkpoints.port,
      responses: [toolCallingAnswer(), finalAnswer('finished')],
      executor: okExecutor(),
    });

    const outcome = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(outcome.status).toBe('completed');
    // LLM step + tool step + completion.
    expect(checkpoints.commits.length).toBeGreaterThanOrEqual(3);
    expect(checkpoints.commits[0]!.lastCommittedStep).toBe(1);
    expect(checkpoints.commits[0]!.status).toBe('in_progress');
    expect(checkpoints.commits[0]!.messageCursor).toBeGreaterThan(0);
    const last = checkpoints.commits[checkpoints.commits.length - 1]!;
    expect(last.status).toBe('completed');
  });

  it('does not commit any checkpoint when the attempt never persists a step', async () => {
    const checkpoints = fakeCheckpoints();
    const h = buildHarness({ checkpoints: checkpoints.port, task: { assignedEmployeeId: undefined } });

    const outcome = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(outcome.status).toBe('failed');
    expect(checkpoints.commits).toHaveLength(0);
  });

  it('keeps running when a checkpoint commit is rejected', async () => {
    const checkpoints = fakeCheckpoints({
      failCommits: { ok: false, reason: 'NOT_ACTIVATED' },
    });
    const h = buildHarness({ checkpoints: checkpoints.port });

    const outcome = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(outcome.status).toBe('completed');
    expect(checkpoints.commits.length).toBeGreaterThan(0);
  });

  it('commits an awaiting-approval checkpoint carrying the approval id', async () => {
    const checkpoints = fakeCheckpoints();
    const executor: IToolExecutor = {
      async execute() {
        return {
          success: false,
          isError: false,
          status: 'approval_required',
          approvalId: 'approval-9',
          content: '{"code":"APPROVAL_REQUIRED"}',
          durationMs: 1,
        };
      },
      isToolAvailable: () => true,
    };
    const h = buildHarness({
      checkpoints: checkpoints.port,
      responses: [toolCallingAnswer()],
      executor,
      employee: { allowedTools: ['web_search'] },
    });

    const outcome = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(outcome.status).toBe('suspended');
    const last = checkpoints.commits[checkpoints.commits.length - 1]!;
    expect(last.status).toBe('awaiting_approval');
    expect(last.pendingApprovalId).toBe('approval-9');
  });

  it('adopts an authoritative checkpoint and feeds its history to the provider', async () => {
    const checkpoints = fakeCheckpoints({
      resume: {
        adoptable: true,
        checkpoint: {
          generation: 1,
          version: 4,
          sessionId: 'sess-adopt',
          lastCommittedStep: 3,
          messageCursor: 0,
          status: 'in_progress',
          budgetVersion: 2,
        },
      },
    });
    const h = buildHarness({ checkpoints: checkpoints.port });
    // Persisted history of the adopted session.
    h.messages.push({
      sessionId: 'sess-adopt',
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
      role: 'tool',
      content: 'previously persisted tool result',
      toolCallId: 'call-7',
      name: 'web_search',
      step: 3,
    });

    const outcome = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(outcome.status).toBe('completed');
    const sent = h.providerMessages[0]!;
    expect(sent.some((m) => m.role === 'tool' && m.content === 'previously persisted tool result')).toBe(
      true
    );
    // The adopted version is carried into the next commit.
    expect(checkpoints.commits[0]!.version).toBe(4);
  });

  it('refuses to start when an unresolved receipt blocks checkpoint adoption', async () => {
    const checkpoints = fakeCheckpoints({
      resume: { adoptable: false, reason: 'UNRESOLVED_RECEIPT' },
    });
    const h = buildHarness({ checkpoints: checkpoints.port });

    const outcome = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(outcome.status).toBe('failed');
    expect(outcome.error).toContain('RECOVERY_RECONCILIATION_REQUIRED');
    expect(h.providerMessages).toHaveLength(0);
    expect(h.failures[0]!.error).toContain('RECOVERY_RECONCILIATION_REQUIRED');
  });

  it('refuses to start when the authoritative checkpoint is inconsistent', async () => {
    const checkpoints = fakeCheckpoints({
      resume: { adoptable: false, reason: 'INCONSISTENT' },
    });
    const h = buildHarness({ checkpoints: checkpoints.port });

    const outcome = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(outcome.status).toBe('failed');
    expect(outcome.error).toContain('CHECKPOINT_INCONSISTENT');
    expect(h.providerMessages).toHaveLength(0);
  });

  it('does not commit checkpoints for an approval-suspension block reason', async () => {
    const checkpoints = fakeCheckpoints({
      resume: { adoptable: false, reason: 'AWAITING_APPROVAL' },
    });
    const h = buildHarness({
      checkpoints: checkpoints.port,
      responses: [finalAnswer('continued')],
    });

    const outcome = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    // A pending approval is not a hard stop: a fresh attempt proceeds and the
    // approval gate re-evaluates. Adoption simply does not happen.
    expect(outcome.status).toBe('completed');
    expect(checkpoints.commits[0]!.version).toBeUndefined();
  });
});

describe('AgentRuntimeManager — security', () => {
  it('never persists provider credentials in messages', async () => {
    const h = buildHarness();
    await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    const serialized = JSON.stringify(h.messages);
    expect(serialized).not.toContain('sk-test');
    expect(serialized).not.toContain('apiKey');
  });

  it('never persists provider credentials in steps', async () => {
    const h = buildHarness();
    await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(JSON.stringify(h.steps)).not.toContain('sk-test');
  });

  it('does not resolve credentials for a task in another organization', async () => {
    const h = buildHarness();
    await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: '507f1f77bcf86cd799439999',
    });
    expect(h.credentialsResolved).toBe(0);
  });
});
// ---------------------------------------------------------------------------
// P29-4.2 Gate B — production-path execution version pinning
// ---------------------------------------------------------------------------

describe('AgentRuntimeManager — agent version gate and pinning', () => {
  it('fails before any dispatch when the agent revision is unavailable', async () => {
    const h = buildHarness({ employee: {} });
    // Simulate the hard gate: the port refuses the revision.
    (h.manager as unknown as { deps: { ports: { employees: { loadEmployee: unknown } } } }).deps.ports
      .employees.loadEmployee = async () => {
      const { AgentVersionUnavailableError } = await import('./errors.js');
      throw new AgentVersionUnavailableError({
        employeeId: '507f1f77bcf86cd799439011',
        organizationId: h.tasks[0]!.organizationId,
        version: 7,
        reason: 'unavailable',
      });
    };

    const outcome = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(outcome.status).toBe('failed');
    expect(h.failures[0]!.error).toContain('AGENT_VERSION_UNAVAILABLE');
    // No provider request, no session, no step: the refusal precedes all work.
    expect(h.models).toHaveLength(0);
    expect(h.sessions).toHaveLength(0);
    expect(h.steps).toHaveLength(0);
  });

  it('executes the pinned agent revision after checkpoint adoption, not the newest one', async () => {
    const adoptSessionId = 'sess-pinned';
    const h = buildHarness({
      pinnedModelByVersion: { 1: 'model-v1' },
      checkpoints: {
        async commit() {
          return { ok: true, version: 1, currentVersion: 1 } as never;
        },
        async getResumeState() {
          return {
            adoptable: true,
            reason: 'OK',
            checkpoint: {
              sessionId: adoptSessionId,
              version: 1,
              lastCommittedStep: 1,
              taskId: h.tasks[0]!.id,
              organizationId: h.tasks[0]!.organizationId,
              executionGeneration: 1,
              status: 'in_progress',
              messageCursor: 1,
            },
          } as never;
        },
      },
      employee: { version: 2 },
    });
    // The adopted session was created with agent revision 1.
    h.sessions.push({
      id: adoptSessionId,
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
      employeeId: h.employees[0]!.id,
      employeeVersion: 1,
      status: 'failed',
      currentStep: 1,
      startedAt: new Date(),
      lastActivityAt: new Date(),
    });

    // The adopted session has persisted history (never continue from an empty one).
    h.messages.push({
      sessionId: adoptSessionId,
      role: 'assistant',
      content: 'prior progress',
      step: 1,
    } as never);

    const outcome = await h.manager.executeTask({
      taskId: h.tasks[0]!.id,
      organizationId: h.tasks[0]!.organizationId,
    });

    expect(outcome.status).toBe('completed');
    // The provider was called with the PINNED revision's model (v1), not v2.
    expect(h.models[0]).toBe('model-v1');
    // The pin was requested explicitly…
    expect(h.requestedVersions).toContain(1);
    // …and the executed session records revision 1.
    expect(h.sessions.some((s) => s.employeeVersion === 1)).toBe(true);
  });
});