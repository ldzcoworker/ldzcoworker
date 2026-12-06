import '../fixtures/recovery-environment.mjs';
import '../../dist/test-utils/env.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { PassiveProviderRecorder, CircuitBreaker } from '@ai-coworker/agent-runtime';
import {
  ProviderAdmissionAttempt,
  admissionEvents,
} from '../../../../packages/agent-runtime/dist/core/provider-admission.js';
import { admissionMetrics } from '../../dist/observability/provider-admission.js';
import { passiveHealthMetrics } from '../../dist/observability/provider-observations.js';
import { startObservabilityServer } from '../../dist/observability/server.js';

const [output] = process.argv.slice(2);
const binding = {
  status: 'verified',
  organizationId: 'private-org',
  providerConfigId: 'private-config',
  providerType: 'qwen',
  configRevision: randomUUID(),
  modelId: 'private-model',
};
const success = { source: 'response', result: 'parsed_success' };
const failure = { source: 'http', status: 503 };
let now = 0;
const count = admissionMetrics(),
  passiveSink = passiveHealthMetrics();
const events = [];
function sink(event) {
  events.push(event);
  count(event);
}
const store = new CircuitBreaker(() => now, { maxTickets: 1 });
const attempt = (s = binding, report = sink) => new ProviderAdmissionAttempt(store, s, report);
function finish(a, e) {
  a.entered();
  a.capture(e);
  a.settled();
  a.complete(true);
}
function reject(expected) {
  assert.throws(() => attempt().admit(), /PROVIDER_ADMISSION_OPEN/);
  assert.equal(events.at(-1), expected);
}
const bypass = attempt({ ...binding, status: 'unverified' });
bypass.admit();
for (const e of [
  success,
  { source: 'http', status: 403 },
  { source: 'http', status: 400 },
  failure,
  failure,
  failure,
]) {
  const a = attempt();
  a.admit();
  finish(a, e);
}
reject('OPEN_COOLDOWN');
now = 30000;
const other = attempt({ ...binding, modelId: 'another' });
other.admit();
reject('TRIAL_CAPACITY_UNAVAILABLE');
other.complete(false);
const unused = attempt();
unused.admit();
reject('TRIAL_OCCUPIED');
unused.complete(false);
const trial = attempt();
trial.admit();
trial.entered();
now += 30001;
trial.capture(success);
trial.settled();
trial.complete(true);
assert.deepEqual(events.slice(-2), ['trial_finalized', 'discarded']);
const eventCount = events.length;
trial.settled();
trial.complete(true);
assert.equal(events.length, eventCount);
const fault = attempt({ ...binding, modelId: 'fault' }, () => {
  throw Error('optional');
});
fault.admit();
finish(fault, success);
const asyncFault = attempt({ ...binding, modelId: 'async-fault' }, () =>
  Promise.reject(Error('optional async'))
);
asyncFault.admit();
finish(asyncFault, success);
const recorder = new PassiveProviderRecorder(passiveSink, () => now, { handles: 1 });
for (const providerType of ['qwen', 'openai', 'deepseek', 'openai-compatible']) {
  for (const e of [
    success,
    failure,
    { source: 'http', status: 401 },
    { source: 'http', status: 400 },
  ]) {
    const handle = recorder.begin({ ...binding, providerType });
    recorder.capture(handle, e);
    recorder.settled(handle);
    recorder.finish(handle);
  }
}
recorder.begin(undefined);
for (const reason of ['control', 'ownership']) recorder.discard(recorder.begin(binding), reason);
recorder.finish(recorder.begin(binding));
recorder.begin(binding);
recorder.begin(binding);
now += 30001;
recorder.snapshot(binding);
const valid = now;
now = -1;
recorder.begin(binding);
now = valid;
const broken = new PassiveProviderRecorder(
  {
    ...passiveSink,
    observed() {
      throw Error('sink');
    },
  },
  () => now
);
const h = broken.begin(binding);
broken.capture(h, success);
broken.settled(h);
broken.finish(h);
const series = [];
for (const [mode, fn] of [
  ['noop', () => {}],
  ['record', count],
]) {
  const ns = [];
  for (let i = 0; i < 120; i++) {
    const t = process.hrtime.bigint();
    for (let j = 0; j < 100; j++) fn('allowed');
    if (i >= 20) ns.push(Number(process.hrtime.bigint() - t) / 100);
  }
  series.push({ mode, ns });
}
const server = await startObservabilityServer(async () => ({ ready: true }));
const ms = [];
let body;
try {
  if (server.port) {
    const url = 'http://127.0.0.1:' + server.port + '/metrics';
    for (let i = 0; i < 32; i++) {
      const start = performance.now(),
        response = await fetch(url);
      assert.equal(response.status, 200);
      body = await response.text();
      if (i >= 2) ms.push(performance.now() - start);
    }
    const rows = body
      .split('\n')
      .filter(
        (l) => l.startsWith('ai_coworker_provider_') && /provider_(admission|health)_/.test(l)
      );
    const events = rows
      .filter((l) => l.includes('admission_events'))
      .map((l) => l.match(/\{event="([^"]+)"\}/)?.[1]);
    assert.deepEqual(events.sort(), [...admissionEvents].sort());
    assert.equal(
      rows.filter((l) =>
        /health_observations_total\{provider="(deepseek|openai|qwen|openai-compatible)",kind="(local|success|configuration|service_failure)"\}/.test(
          l
        )
      ).length,
      16
    );
    assert.equal(
      rows.filter((l) =>
        /health_discarded_total\{reason="(binding|capacity|expired|clock|unknown|control|ownership|telemetry)"\}/.test(
          l
        )
      ).length,
      8
    );
    assert.equal(rows.length, 38);
    for (const secret of [
      binding.organizationId,
      binding.providerConfigId,
      binding.configRevision,
      binding.modelId,
    ])
      assert.ok(!body.includes(secret));
    writeFileSync(output + '.prom', body);
  }
  writeFileSync(
    output,
    JSON.stringify({
      pid: process.pid,
      port: server.port,
      bytes: Buffer.byteLength(body ?? ''),
      ms,
      series,
    })
  );
} finally {
  await server.close();
}
