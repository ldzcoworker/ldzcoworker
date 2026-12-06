import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitForBoundary, waitForTaskBarrier } from './fixtures/wait-for-boundary.mjs';

test('QA-53D-01 terminal task fails before an unreachable body barrier', async () => {
  let releases = 0;
  const gate = {
    entered: new Promise(() => {}),
    release() {
      releases++;
    },
  };
  await assert.rejects(
    waitForTaskBarrier(
      gate,
      Promise.resolve({ status: 'failed', error: 'EXECUTION_DEADLINE_EXCEEDED' }),
      'body'
    ),
    /body was not reached before task termination: .*EXECUTION_DEADLINE_EXCEEDED/
  );
  assert.equal(releases, 1);
  await assert.rejects(
    waitForBoundary(gate.entered, 'IPC', { exit: Promise.resolve({ code: 1 }) }),
    /before child exit/
  );
  await assert.rejects(waitForBoundary(gate.entered, 'silent', { watchdogMs: 25 }), /25 ms/);
});
