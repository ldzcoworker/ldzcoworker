import './recovery-environment.mjs';
import '../../dist/test-utils/env.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import mongoose from 'mongoose';
import { createWorkerRuntime, getWorkerRegistry } from '../../dist/runtime/host.js';
import { createProviderLedgerProtocol } from '../../dist/runtime/attempt-ledger.js';
import { budgetPort } from '../../dist/runtime/budget-port.js';
import { messagePort } from '../../dist/runtime/ports.js';
import { closePublisher } from '../../dist/runtime/publisher.js';

assert.ok(process.send, 'Launch with the native test parent');
const [job] = await once(process, 'message');
const send = (event, detail = {}) =>
  new Promise((resolve, reject) => {
    process.send({ event, pid: process.pid, at: new Date().toISOString(), ...detail }, (e) =>
      e ? reject(e) : resolve()
    );
  });
const registry = getWorkerRegistry();
try {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: job.dbName });
  assert.equal(mongoose.connection.name, process.env.MONGODB_DB_NAME);
  await registry.start();
  const protocol = createProviderLedgerProtocol();
  const targets = {
    C1: [protocol.ledger, 'beginAttempt'],
    C2: [protocol.ledger, 'markDispatched'],
    C4: [budgetPort, 'settle'],
    C5: [protocol.ledger, 'settleAttempt'],
    success: [messagePort, 'append'],
  };
  // The original leased write is real. Only the disposable worker's lease duration is shortened.
  const reserve = budgetPort.reserve.bind(budgetPort);
  budgetPort.reserve = (input) => reserve({ ...input, ttlMs: 3000 });
  if (job.boundary in targets) {
    const [port, method] = targets[job.boundary];
    port[method] = async () => {
      await send('boundary', { boundary: job.boundary, method });
      await new Promise(() => {});
    };
  }
  const modules = [
    import.meta.resolve('../../dist/runtime/host.js'),
    import.meta.resolve('../../dist/runtime/attempt-ledger.js'),
    import.meta.resolve('@ai-coworker/agent-runtime'),
    import.meta.resolve('@ai-coworker/database'),
  ];
  assert.ok(modules.every((url) => /\/dist\/.*\.js$/.test(url)));
  await send('ready', { workerId: registry.workerId, dbName: mongoose.connection.name, modules });
  const result = await createWorkerRuntime(protocol).executeTask(job.task);
  await send('result', { status: result.status });
} catch (error) {
  await send('failure', { message: error.message });
  process.exitCode = 1;
} finally {
  await registry.stop();
  await closePublisher();
  await mongoose.disconnect();
  process.disconnect();
}
