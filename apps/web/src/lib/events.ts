// =============================================================================
// Realtime Event Store — Dedupe, Ordering, Task Projection
// =============================================================================

import type { RealtimeEvent, RealtimeEventType, TaskStatus } from '@ai-coworker/shared';

export interface TaskRow {
  id: string;
  title: string;
  description: string;
  status: string;
  priority: string;
  assignedEmployeeId?: string;
  assignedEmployeeName?: string;
  createdAt: string;
  updatedAt: string;
  progress?: number;
  error?: string;
}

/** Event types that mutate a task row in the list. */
const TASK_STATUS_EVENTS: Partial<Record<RealtimeEventType, TaskStatus>> = {
  'task.created': 'draft',
  'task.started': 'running',
  'task.waiting_for_input': 'waiting_for_input',
  'task.completed': 'completed',
  'task.failed': 'failed',
  'task.cancelled': 'cancelled',
};

/**
 * Bounded, deduplicating store for realtime events.
 * Events arriving out of order are still applied; ordering is preserved by
 * timestamp for display purposes.
 */
export class EventStore {
  private readonly seen = new Set<string>();
  private readonly order: string[] = [];
  private readonly events: RealtimeEvent[] = [];
  private readonly maxSize: number;

  constructor(maxSize = 500) {
    this.maxSize = Math.max(10, maxSize);
  }

  /** Returns true when the event was new (and therefore applied). */
  add(event: RealtimeEvent): boolean {
    if (!event?.id || this.seen.has(event.id)) return false;

    this.seen.add(event.id);
    this.order.push(event.id);
    this.events.push(event);

    // Evict oldest beyond the cap.
    while (this.events.length > this.maxSize) {
      const removed = this.events.shift();
      if (removed) this.seen.delete(removed.id);
      this.order.shift();
    }

    return true;
  }

  /** Newest-first, stable by insertion order for equal timestamps. */
  list(): RealtimeEvent[] {
    return [...this.events].sort((a, b) => {
      const delta = Date.parse(a.timestamp) - Date.parse(b.timestamp);
      return delta !== 0 ? -delta : 0;
    });
  }

  size(): number {
    return this.events.length;
  }

  clear(): void {
    this.seen.clear();
    this.order.length = 0;
    this.events.length = 0;
  }
}

/**
 * Apply one realtime event to a task list.
 * Unknown tasks are left untouched (the list will refetch), and terminal
 * states are never regressed by a late event.
 */
export function reduceTaskEvent(tasks: TaskRow[], event: RealtimeEvent): TaskRow[] {
  if (!event.taskId) return tasks;

  const index = tasks.findIndex((t) => t.id === event.taskId);
  if (index === -1) return tasks;

  const current = tasks[index]!;
  const nextStatus = TASK_STATUS_EVENTS[event.type];
  const patch: Partial<TaskRow> = {};

  if (nextStatus && !isTerminal(current.status)) {
    patch.status = nextStatus;
  }

  if (event.type === 'task.completed') {
    patch.progress = 100;
    patch.error = undefined;
  }

  if (event.type === 'task.progress') {
    const step = event.data?.step;
    // Progress is indicative only; keep the task status unchanged.
    if (typeof step === 'number') patch.updatedAt = event.timestamp;
  }

  if (event.type === 'task.failed' && typeof event.data?.error === 'string') {
    patch.error = event.data.error;
  }

  if (Object.keys(patch).length === 0) return tasks;

  const copy = [...tasks];
  copy[index] = { ...current, ...patch };
  return copy;
}

export function isTerminal(status: string): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

/** Human label for an event (timeline rendering). */
export function describeEvent(event: RealtimeEvent): string {
  switch (event.type) {
    case 'task.created':
      return 'Task created';
    case 'task.started':
      return 'Execution started';
    case 'task.progress':
      return `Step ${String(event.data?.step ?? '?')} completed`;
    case 'task.waiting_for_input':
      return 'Waiting for human approval';
    case 'task.completed':
      return 'Task completed';
    case 'task.failed':
      return `Task failed${event.data?.error ? `: ${String(event.data.error)}` : ''}`;
    case 'task.cancelled':
      return 'Task cancelled';
    case 'tool.started':
      return `Tool started: ${String(event.data?.tool ?? 'unknown')}`;
    case 'tool.completed':
      return `Tool ${event.data?.isError ? 'failed' : 'completed'}: ${String(event.data?.tool ?? 'unknown')}`;
    case 'approval.required':
      return `Approval required: ${String(event.data?.tool ?? 'unknown')}`;
    default:
      return event.type;
  }
}
