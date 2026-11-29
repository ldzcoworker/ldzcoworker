// =============================================================================
// Event Store & Task Projection Tests
// =============================================================================

import { describe, it, expect } from 'vitest';
import type { RealtimeEvent } from '@ai-coworker/shared';
import { EventStore, reduceTaskEvent, isTerminal, describeEvent, type TaskRow } from './events';

function ev(overrides: Partial<RealtimeEvent> = {}): RealtimeEvent {
  return {
    id: 'e1',
    type: 'task.started',
    organizationId: 'org-1',
    taskId: 'task-1',
    timestamp: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function row(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: 'task-1',
    title: 'T',
    description: 'D',
    status: 'queued',
    priority: 'normal',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('EventStore', () => {
  it('accepts new events and rejects duplicates by id', () => {
    const store = new EventStore();
    expect(store.add(ev())).toBe(true);
    expect(store.add(ev())).toBe(false);
    expect(store.size()).toBe(1);
  });

  it('keeps distinct events with the same task', () => {
    const store = new EventStore();
    store.add(ev({ id: 'a' }));
    store.add(ev({ id: 'b', type: 'task.completed' }));
    expect(store.size()).toBe(2);
  });

  it('evicts the oldest events beyond the cap', () => {
    const store = new EventStore(10);
    for (let i = 0; i < 15; i += 1) {
      store.add(ev({ id: `e-${i}` }));
    }
    expect(store.size()).toBe(10);
    expect(store.list().some((e) => e.id === 'e-0')).toBe(false);
  });

  it('returns events newest-first', () => {
    const store = new EventStore();
    store.add(ev({ id: 'old', timestamp: '2026-01-01T00:00:00.000Z' }));
    store.add(ev({ id: 'new', timestamp: '2026-01-01T00:01:00.000Z' }));
    expect(store.list()[0]!.id).toBe('new');
  });

  it('rejects malformed events without an id', () => {
    const store = new EventStore();
    expect(store.add({ ...ev(), id: '' })).toBe(false);
  });

  it('clears all state', () => {
    const store = new EventStore();
    store.add(ev());
    store.clear();
    expect(store.size()).toBe(0);
    expect(store.add(ev())).toBe(true);
  });
});

describe('reduceTaskEvent', () => {
  it('applies a started transition', () => {
    const next = reduceTaskEvent([row()], ev({ type: 'task.started' }));
    expect(next[0]!.status).toBe('running');
  });

  it('applies a completion and clears the error', () => {
    const next = reduceTaskEvent(
      [row({ status: 'running', error: 'boom' })],
      ev({ type: 'task.completed' })
    );
    expect(next[0]!.status).toBe('completed');
    expect(next[0]!.error).toBeUndefined();
    expect(next[0]!.progress).toBe(100);
  });

  it('records the failure message', () => {
    const next = reduceTaskEvent(
      [row({ status: 'running' })],
      ev({ type: 'task.failed', data: { error: 'provider down' } })
    );
    expect(next[0]!.status).toBe('failed');
    expect(next[0]!.error).toBe('provider down');
  });

  it('marks waiting_for_input', () => {
    const next = reduceTaskEvent([row({ status: 'running' })], ev({ type: 'task.waiting_for_input' }));
    expect(next[0]!.status).toBe('waiting_for_input');
  });

  it('never regresses a terminal status from a late event', () => {
    const next = reduceTaskEvent([row({ status: 'completed' })], ev({ type: 'task.started' }));
    expect(next[0]!.status).toBe('completed');
  });

  it('ignores events for other tasks', () => {
    const tasks = [row()];
    expect(reduceTaskEvent(tasks, ev({ taskId: 'other' }))).toBe(tasks);
  });

  it('ignores progress events for status but keeps the row count stable', () => {
    const tasks = [row({ status: 'running' })];
    const next = reduceTaskEvent(tasks, ev({ type: 'task.progress', data: { step: 3 } }));
    expect(next[0]!.status).toBe('running');
    expect(next).toHaveLength(1);
  });

  it('does not mutate the input array', () => {
    const tasks = [row()];
    const next = reduceTaskEvent(tasks, ev({ type: 'task.completed' }));
    expect(tasks[0]!.status).toBe('queued');
    expect(next[0]!.status).toBe('completed');
  });
});

describe('helpers', () => {
  it('identifies terminal statuses', () => {
    expect(isTerminal('completed')).toBe(true);
    expect(isTerminal('failed')).toBe(true);
    expect(isTerminal('cancelled')).toBe(true);
    expect(isTerminal('running')).toBe(false);
  });

  it('describes events for the timeline', () => {
    expect(describeEvent(ev({ type: 'tool.started', data: { tool: 'datetime.now' } }))).toContain(
      'datetime.now'
    );
    expect(
      describeEvent(ev({ type: 'task.failed', data: { error: 'timeout' } }))
    ).toContain('timeout');
  });
});
