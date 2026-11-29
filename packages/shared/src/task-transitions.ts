// =============================================================================
// Task State Machine — Single Authoritative Policy
// =============================================================================
// Every component (API, worker, runtime, recovery) must use this module.
// Terminal states can never be reopened; `failed` may only be retried
// explicitly via the documented retry operation.

import type { TaskStatus } from './index.js';

export const TASK_STATUSES: readonly TaskStatus[] = [
  'draft',
  'pending',
  'queued',
  'running',
  'waiting_for_input',
  'completed',
  'failed',
  'cancelled',
] as const;

export const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = [
  'completed',
  'failed',
  'cancelled',
] as const;

/**
 * Valid transitions. `failed → pending` is the retry path and must only be
 * triggered by an explicit user/administrator action.
 */
export const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = Object.freeze({
  draft: ['pending', 'cancelled'],
  pending: ['queued', 'cancelled'],
  queued: ['running', 'cancelled'],
  running: ['completed', 'failed', 'waiting_for_input', 'cancelled'],
  waiting_for_input: ['queued', 'cancelled'],
  completed: [],
  failed: ['pending'],
  cancelled: [],
});

export class TaskTransitionError extends Error {
  public readonly code = 'INVALID_STATE_TRANSITION';
  public readonly from: string;
  public readonly to: string;

  constructor(from: string, to: string, detail?: string) {
    super(
      detail ??
        `Cannot transition task from '${from}' to '${to}'`
    );
    this.name = 'TaskTransitionError';
    this.from = from;
    this.to = to;
  }
}

export function isTaskStatus(value: string): value is TaskStatus {
  return (TASK_STATUSES as readonly string[]).includes(value);
}

export function isTerminalTaskStatus(status: string): boolean {
  return (TERMINAL_TASK_STATUSES as readonly string[]).includes(status);
}

export function canTransitionTask(from: string, to: string): boolean {
  if (!isTaskStatus(from) || !isTaskStatus(to)) return false;
  return TASK_TRANSITIONS[from].includes(to);
}

export function assertTaskTransition(from: string, to: string): void {
  if (!canTransitionTask(from, to)) {
    throw new TaskTransitionError(from, to);
  }
}

/** Source states an actor may atomically move FROM to reach `to`. */
export function allowedSourceStates(to: TaskStatus): TaskStatus[] {
  return TASK_STATUSES.filter((from) => TASK_TRANSITIONS[from].includes(to));
}

/**
 * States in which a task is still being worked on (or waiting for a human).
 * Used by the stuck-task sweeper to decide what may need recovery.
 */
export function isActiveTaskStatus(status: string): boolean {
  return status === 'queued' || status === 'running' || status === 'waiting_for_input';
}

/**
 * Suspended tasks wait for a human decision and must never be treated as
 * ordinary stuck executions by recovery.
 */
export function isAwaitingHuman(status: string): boolean {
  return status === 'waiting_for_input';
}
