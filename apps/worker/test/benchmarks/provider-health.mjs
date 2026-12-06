import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cpus, release, totalmem } from 'node:os';
import { writeFileSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import { CircuitBreaker, PassiveProviderRecorder } from '@ai-coworker/agent-runtime';

const [output] = process.argv.slice(2);
const clock = { now: 0 };
const readClock = () => clock.now;
const fail = { source: 'http', status: 503 };
const success = { source: 'response', result: 'parsed_success' };
const neutral = { source: 'http', status: 400 };
const sink = { observed() {}, discarded() {} };
const observations = [],
  memory = [];
const subject = (i) => ({
  status: 'verified',
  organizationId: 'org-' + Math.floor(i / 32),
  providerType: 'qwen',
  providerConfigId: 'config-' + i,
  modelId: 'model-' + i,
  configRevision: randomUUID(),
});
function sample(label, store, fraction, cap, prepare, operation, cleanup = () => {}) {
  const ns = [];
  let cpuMicros = 0;
  for (let i = 0; i < 72; i++) {
    const input = prepare(i);
    const cpu = process.cpuUsage();
    const start = process.hrtime.bigint();
    const result = operation(input);
    const delta = Number(process.hrtime.bigint() - start);
    const used = process.cpuUsage(cpu);
    cleanup(input, result);
    if (i >= 8) {
      ns.push(delta);
      cpuMicros += used.user + used.system;
    }
  }
  observations.push({ label, fraction, cap, ns, cpuMicros, occupancy: store.sizes });
}
function open(store, target) {
  for (let i = 0; i < 3; i++) {
    const grant = store.admit(target);
    assert.equal(grant.kind, 'ALLOW');
    assert.equal(store.observe(target, grant.ticket, fail), 'accepted');
  }
}
function latency(cap, fraction) {
  clock.now = 0;
  const store = new CircuitBreaker(readClock, {
    maxEntries: cap,
    maxTickets: cap,
    perOrganization: cap === 1024 ? 64 : 256,
  });
  const count = Math.max(2, Math.floor(cap * fraction));
  const keys = Array.from({ length: count }, (_, i) => subject(i));
  const [target, closed] = keys;
  for (const s of keys) store.finish(s, store.admit(s).ticket);
  const series = (name, prepare, op, clean) =>
    sample(name, store, fraction, cap, prepare, op, clean);
  series(
    'closed grant',
    () => closed,
    (s) => store.admit(s),
    (s, g) => store.finish(s, g.ticket)
  );
  series(
    'success observation',
    () => store.admit(closed),
    (g) => store.observe(closed, g.ticket, success)
  );
  series(
    'snapshot',
    () => closed,
    (s) => store.snapshot(s)
  );
  open(store, target);
  series(
    'open rejection',
    () => target,
    (s) => store.admit(s),
    (_, r) => assert.equal(r.cause, 'OPEN_COOLDOWN')
  );
  clock.now += 30000;
  series(
    'half-open grant',
    () => target,
    (s) => store.admit(s),
    (s, g) => {
      assert.equal(g.trial, true);
      store.abandonTrial(s, g.ticket);
    }
  );
  const trial = store.admit(target);
  series(
    'occupied rejection',
    () => target,
    (s) => store.admit(s),
    (_, r) => assert.equal(r.cause, 'TRIAL_OCCUPIED')
  );
  store.abandonTrial(target, trial.ticket);
  series(
    'started finalization',
    () => {
      const g = store.admit(target);
      store.startTrial(target, g.ticket);
      return g;
    },
    (g) => store.finalizeTrial(target, g.ticket, fail),
    () => {
      // Cooldown advances on a separate clock. Refresh filler activity before its retention expires.
      clock.now += 30000;
      if (clock.now % 600000 === 0)
        for (const s of keys.slice(1)) store.finish(s, store.admit(s).ticket);
    }
  );
  const permits = Array.from({ length: cap }, () => store.admit(closed));
  assert.equal(store.sizes.tickets, cap);
  series(
    'capacity bypass',
    () => closed,
    (s) => store.admit(s),
    (_, r) => assert.equal(r.reason, 'capacity')
  );
  for (const g of permits) store.finish(closed, g.ticket);
  series(
    'multi-organization churn',
    (i) => subject(count + i * 32),
    (s) => store.admit(s),
    (s, g) => store.finish(s, g.ticket)
  );
  const end = process.hrtime.bigint();
  clock.now += 900001;
  store.snapshot(target);
  observations.push({
    label: 'retention sweep',
    cap,
    fraction,
    ns: [Number(process.hrtime.bigint() - end)],
    occupancy: store.sizes,
  });
}
function record(stage, cycle, cap, breaker, passive) {
  global.gc();
  memory.push({
    stage,
    cycle,
    cap,
    ...process.memoryUsage(),
    breaker: breaker.sizes,
    passive: passive.sizes,
  });
}
function saturation(cap) {
  clock.now = 0;
  const perOrganization = cap === 1024 ? 64 : 256;
  const breaker = new CircuitBreaker(readClock, {
    maxEntries: cap,
    maxTickets: cap,
    perOrganization,
  });
  const passive = new PassiveProviderRecorder(sink, readClock);
  for (let cycle = 0; cycle < 3; cycle++) {
    record('before', cycle, cap, breaker, passive);
    const keys = Array.from({ length: cap }, (_, i) => subject(i));
    for (const s of keys) open(breaker, s);
    const extra = subject(cap + 32);
    assert.equal(breaker.admit(extra).reason, 'capacity');
    clock.now += 30000;
    const tickets = keys.map((s, i) => {
      const g = breaker.admit(s);
      assert.equal(g.trial, true);
      if (i % 2) assert.equal(breaker.startTrial(s, g.ticket), 'current');
      if (i < 1024) assert.equal(typeof passive.begin(s), 'symbol');
      return g.ticket;
    });
    assert.equal(passive.begin(extra), undefined);
    assert.deepEqual(breaker.sizes, { entries: cap, tickets: cap });
    assert.deepEqual(passive.sizes, { subjects: 1024, handles: 1024 });
    record('half pending, half started', cycle, cap, breaker, passive);
    clock.now += 900001;
    passive.snapshot(extra);
    breaker.snapshot(extra);
    assert.equal(breaker.sizes.tickets, cap);
    assert.equal(passive.sizes.handles, 0);
    record('expired occupied', cycle, cap, breaker, passive);
    const monotonic = clock.now;
    for (const invalid of [NaN, monotonic - 1]) {
      clock.now = invalid;
      assert.equal(breaker.admit(keys[0]).cause, 'TRIAL_OCCUPIED');
      assert.equal(breaker.admit(extra).reason, 'clock');
    }
    clock.now = monotonic;
    for (const [i, s] of keys.entries()) {
      assert.equal(breaker.admit(s).cause, 'TRIAL_OCCUPIED');
      assert.equal(breaker.finalizeTrial(extra, tickets[i], success), 'ignored');
      const res =
        i % 2 ? breaker.finalizeTrial(s, tickets[i], success) : breaker.abandonTrial(s, tickets[i]);
      assert.equal(res, 'ignored'); // Retired, but its expired observation has no authority.
      if (i < 1024) {
        const h = passive.begin(s);
        passive.capture(h, [success, neutral, fail][i % 3]);
        passive.settled(h);
        passive.finish(h);
      }
    }
    clock.now += 900001;
    breaker.snapshot(extra);
    passive.snapshot(extra);
    assert.deepEqual(breaker.sizes, { entries: 0, tickets: 0 });
    assert.deepEqual(passive.sizes, { subjects: 0, handles: 0 });
    record('retired and swept', cycle, cap, breaker, passive);
  }
  const occupied = [];
  for (let i = 0; i <= perOrganization; i++) {
    const s = { ...subject(i), organizationId: 'one' };
    const g = breaker.admit(s);
    if (i < perOrganization) {
      assert.equal(g.kind, 'ALLOW');
      occupied.push([s, g.ticket]);
    } else assert.equal(g.reason, 'capacity');
  }
  for (const [s, g] of occupied) breaker.finish(s, g);
}
const eventLoop = monitorEventLoopDelay({ resolution: 10 });
eventLoop.enable();
// Probe the time and identity edges through the public interfaces.
clock.now = 0;
const bounded = new CircuitBreaker(readClock, {
  threshold: 10,
  cooldownMs: 300000,
  trialMs: 120000,
  retentionMs: 3600000,
});
const longest = { ...subject(1), modelId: 'm'.repeat(128) };
const initial = bounded.admit(longest);
assert.equal(initial.kind, 'ALLOW');
assert.equal(bounded.admit({ ...longest, modelId: 'm'.repeat(129) }).reason, 'identity');
bounded.finish(longest, initial.ticket);
clock.now = 3599999;
bounded.snapshot(longest);
assert.equal(bounded.sizes.entries, 1);
clock.now++;
bounded.snapshot(longest);
assert.equal(bounded.sizes.entries, 0);
const passiveBound = new PassiveProviderRecorder(sink, readClock);
const handles = [];
for (let i = 0; i <= 64; i++) {
  const h = passiveBound.begin({ ...subject(i), organizationId: 'same' });
  if (i < 64) {
    assert.equal(typeof h, 'symbol');
    handles.push(h);
  } else assert.equal(h, undefined);
}
for (const h of handles) passiveBound.discard(h, 'control');
for (const cap of [1024, 4096]) {
  for (const f of [0, 0.25, 0.5, 0.9, 1]) {
    await wait(20);
    latency(cap, f);
  }
  await wait(20);
  saturation(cap);
}
await wait(20);
eventLoop.disable();
writeFileSync(
  output,
  JSON.stringify({
    pid: process.pid,
    node: process.version,
    os: release(),
    cpu: cpus()[0].model,
    logicalCpus: cpus().length,
    ram: totalmem(),
    memory,
    observations,
    eventLoopMaxNs: eventLoop.max,
  })
);
