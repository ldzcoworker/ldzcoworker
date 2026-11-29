// =============================================================================
// Correlation context isolation (P29-2)
// =============================================================================

import { describe, it, expect } from 'vitest';
import {
  getLogContext,
  logContextFields,
  patchLogContext,
  runWithLogContext,
} from './context.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('correlation context', () => {
  it('keeps concurrent contexts isolated across awaits', async () => {
    const results = await Promise.all([
      runWithLogContext({ correlationId: 'a', taskId: 'task-a' }, async () => {
        await delay(10);
        patchLogContext({ organizationId: 'org-a' });
        await delay(10);
        return logContextFields();
      }),
      runWithLogContext({ correlationId: 'b', taskId: 'task-b' }, async () => {
        await delay(5);
        return logContextFields();
      }),
    ]);

    expect(results[0]).toMatchObject({
      correlationId: 'a',
      taskId: 'task-a',
      organizationId: 'org-a',
    });
    expect(results[1]).toMatchObject({ correlationId: 'b', taskId: 'task-b' });
    expect(results[1]).not.toHaveProperty('organizationId');
    expect(results[1]?.taskId).not.toBe('task-a');
  });

  it('does not leak context outside the run scope', async () => {
    expect(getLogContext()).toEqual({});
    await runWithLogContext({ requestId: 'r1' }, async () => {
      expect(getLogContext().requestId).toBe('r1');
    });
    expect(getLogContext()).toEqual({});
  });

  it('omits empty and undefined fields from log records', () => {
    const fields = runWithLogContext(
      { requestId: 'r1', taskId: '', correlationId: undefined as unknown as string },
      () => logContextFields()
    );
    expect(fields).toEqual({ requestId: 'r1' });
  });

  it('patch outside a context is a no-op', () => {
    patchLogContext({ userId: 'u1' });
    expect(getLogContext()).toEqual({});
  });
});
