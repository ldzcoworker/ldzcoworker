import { describe, it, expect } from 'vitest';
import {
  TASK_STATUSES,
  TASK_TRANSITIONS,
  TERMINAL_TASK_STATUSES,
  allowedSourceStates,
  assertTaskTransition,
  canTransitionTask,
  isActiveTaskStatus,
  isAwaitingHuman,
  isTerminalTaskStatus,
  TaskTransitionError,
} from './task-transitions.js';
import type { TaskStatus } from './index.js';

/** Table-driven expectations (source of truth for the policy). */
const EXPECTED: Record<TaskStatus, TaskStatus[]> = {
  draft: ['pending', 'cancelled'],
  pending: ['queued', 'cancelled'],
  queued: ['running', 'cancelled'],
  running: ['completed', 'failed', 'waiting_for_input', 'cancelled'],
  waiting_for_input: ['queued', 'cancelled'],
  completed: [],
  failed: ['pending'],
  cancelled: [],
};

describe('task transition policy', () => {
  it('declares every status', () => {
    expect(TASK_STATUSES).toHaveLength(8);
    expect(Object.keys(TASK_TRANSITIONS).sort()).toEqual([...TASK_STATUSES].sort());
  });

  describe.each(TASK_STATUSES)('from %s', (from) => {
    it.each(TASK_STATUSES)('to %s matches the table', (to) => {
      const expected = EXPECTED[from].includes(to);
      expect(canTransitionTask(from, to)).toBe(expected);
    });
  });

  it('rejects every transition out of completed and cancelled', () => {
    for (const terminal of ['completed', 'cancelled'] as const) {
      for (const target of TASK_STATUSES) {
        expect(canTransitionTask(terminal, target)).toBe(false);
      }
    }
  });

  it('keeps failed terminal except for the explicit retry path', () => {
    for (const target of TASK_STATUSES) {
      expect(canTransitionTask('failed', target)).toBe(target === 'pending');
    }
  });

  it('only reopens failed tasks to pending (explicit retry)', () => {
    expect(TASK_TRANSITIONS.failed).toEqual(['pending']);
  });

  it('never skips directly from queued to completed', () => {
    expect(canTransitionTask('queued', 'completed')).toBe(false);
  });

  it('never moves running back to pending', () => {
    expect(canTransitionTask('running', 'pending')).toBe(false);
  });

  it('requires running to reach waiting_for_input', () => {
    expect(canTransitionTask('running', 'waiting_for_input')).toBe(true);
    expect(canTransitionTask('queued', 'waiting_for_input')).toBe(false);
  });

  it('rejects unknown statuses', () => {
    expect(canTransitionTask('running', 'nonsense')).toBe(false);
    expect(canTransitionTask('nonsense', 'running')).toBe(false);
  });
});

describe('assertTaskTransition', () => {
  it('returns silently for a valid transition', () => {
    expect(() => assertTaskTransition('queued', 'running')).not.toThrow();
  });

  it('throws a typed error with from/to for an invalid transition', () => {
    try {
      assertTaskTransition('completed', 'running');
      throw new Error('expected a throw');
    } catch (error) {
      expect(error).toBeInstanceOf(TaskTransitionError);
      const typed = error as TaskTransitionError;
      expect(typed.code).toBe('INVALID_STATE_TRANSITION');
      expect(typed.from).toBe('completed');
      expect(typed.to).toBe('running');
    }
  });
});

describe('helpers', () => {
  it('computes allowed source states for a target', () => {
    expect(allowedSourceStates('running')).toEqual(['queued']);
    expect(allowedSourceStates('completed')).toEqual(['running']);
    expect(allowedSourceStates('queued')).toEqual(['pending', 'waiting_for_input']);
    expect(allowedSourceStates('pending')).toEqual(['draft', 'failed']);
    expect(allowedSourceStates('cancelled').sort()).toEqual(
      ['draft', 'pending', 'queued', 'running', 'waiting_for_input'].sort()
    );
  });

  it('flags terminal states', () => {
    expect(isTerminalTaskStatus('completed')).toBe(true);
    expect(isTerminalTaskStatus('failed')).toBe(true);
    expect(isTerminalTaskStatus('cancelled')).toBe(true);
    expect(isTerminalTaskStatus('running')).toBe(false);
  });

  it('flags active and human-waiting states', () => {
    expect(isActiveTaskStatus('queued')).toBe(true);
    expect(isActiveTaskStatus('running')).toBe(true);
    expect(isActiveTaskStatus('waiting_for_input')).toBe(true);
    expect(isActiveTaskStatus('completed')).toBe(false);
    expect(isAwaitingHuman('waiting_for_input')).toBe(true);
    expect(isAwaitingHuman('running')).toBe(false);
  });
});
