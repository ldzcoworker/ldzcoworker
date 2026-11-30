import { describe, it, expect, vi } from 'vitest';
import type { ProviderConfigBinding } from '@ai-coworker/shared';
import { PassiveProviderRecorder, passiveAttempt } from './passive-provider-observer.js';
import { CircuitBreaker } from './circuit-breaker.js';
const subject = {
  status: 'verified',
  organizationId: 'org',
  providerType: 'qwen',
  providerConfigId: 'cfg',
  configRevision: 'ab12ab12-0000-4000-8000-000000000001',
  modelId: 'qwen-max',
} as const;
const success = { source: 'response', result: 'parsed_success' } as const;
function fixture(bounds: ConstructorParameters<typeof PassiveProviderRecorder>[2] = {}) {
  const sink = { observed: vi.fn(), discarded: vi.fn() },
    clock = { now: 0 };
  const recorder = new PassiveProviderRecorder(sink, () => clock.now, bounds);
  function observe(s: ProviderConfigBinding = subject) {
    const obs = passiveAttempt(recorder, s);
    obs.entered();
    obs.capture(success);
    obs.settled();
    obs.end();
    return obs;
  }
  return { recorder, sink, clock, observe };
}
describe('passive provider observation', () => {
  it('P01/P14 stores one detached read-only aggregate for a verified image', () => {
    const f = fixture();
    f.observe();
    const view = f.recorder.snapshot(subject)!;
    f.observe();
    expect(view.count).toBe(1);
    expect(Object.isFrozen(view)).toBe(true);
    expect(f.recorder.snapshot(subject)?.count).toBe(2);
  });
  it('P02 rejects missing, invalid or unspecified bindings without a shared key', () => {
    const f = fixture();
    for (const b of [
      undefined,
      { status: 'unavailable', reason: 'missing_revision' },
      { ...subject, modelId: '' },
      { ...subject, configRevision: 'bad' },
    ]) {
      expect(f.recorder.begin(b as ProviderConfigBinding)).toBeUndefined();
    }
    expect(f.recorder.sizes).toEqual({ subjects: 0, handles: 0 });
  });
  it('P03 isolates tenant, provider, configuration, revision and model', () => {
    const f = fixture();
    for (const s of [
      subject,
      { ...subject, organizationId: 'other' },
      { ...subject, providerType: 'deepseek' as const },
      { ...subject, providerConfigId: 'c2' },
      { ...subject, configRevision: subject.configRevision.replace(/1$/, '2') },
      { ...subject, modelId: 'another' },
    ])
      f.observe(s);
    expect(f.recorder.sizes.subjects).toBe(6);
    expect(f.recorder.snapshot(subject)?.count).toBe(1);
  });
  it('P04/P05/P15 ignores duplicate, forged, retired and foreign-store tickets', () => {
    const a = fixture(),
      b = fixture(),
      id = a.recorder.begin(subject)!;
    b.recorder.capture(id, success);
    b.recorder.settled(id);
    b.recorder.finish(id);
    a.recorder.capture(id, success);
    a.recorder.settled(id);
    a.recorder.finish(id);
    a.recorder.finish(id);
    a.recorder.finish(Symbol());
    expect(b.recorder.sizes.subjects).toBe(0);
    expect(a.sink.observed).toHaveBeenCalledTimes(1);
  });
  it('P06/P18 expires at equality and late callbacks cannot mutate recreated entries', () => {
    const f = fixture({ lifetime: 10, ttl: 20 }),
      old = passiveAttempt(f.recorder, subject);
    old.entered();
    f.clock.now = 10;
    old.capture(success);
    old.settled();
    old.end();
    expect(f.sink.observed).not.toHaveBeenCalled();
    expect(f.recorder.sizes.handles).toBe(0);
    f.clock.now = 20;
    expect(f.recorder.snapshot(subject)).toBeUndefined();
    f.observe();
    old.end();
    f.clock.now = 3;
    expect(f.recorder.begin(subject)).toBeUndefined();
    f.clock.now = NaN;
    expect(f.recorder.snapshot(subject)).toBeUndefined();
    f.clock.now = 21;
    expect(f.recorder.snapshot(subject)?.count).toBe(1);
  });
  it('P07/P08 bounds handles, subjects and per-tenant state under pressure', () => {
    const f = fixture({ subjects: 3, tenant: 2, handles: 1 });
    const id = f.recorder.begin(subject)!;
    for (let i = 0; i < 200; i++) expect(f.recorder.begin(subject)).toBeUndefined();
    expect(f.recorder.sizes.handles).toBe(1);
    f.recorder.discard(id, 'control');
    for (let i = 0; i < 200; i++) f.observe({ ...subject, modelId: 'm' + i });
    expect(f.recorder.sizes.subjects).toBe(2);
    f.observe({ ...subject, organizationId: 'two' });
    f.observe({ ...subject, organizationId: 'three' });
    expect(f.recorder.sizes).toEqual({ subjects: 3, handles: 0 });
  });
  it('P09/P10 requires fetch entry, finalization and recognized typed evidence', () => {
    const f = fixture();
    const absent = passiveAttempt(f.recorder, subject);
    absent.capture(success);
    absent.end();
    const unfinished = passiveAttempt(f.recorder, subject);
    unfinished.entered();
    unfinished.capture(success);
    unfinished.end();
    const malformed = passiveAttempt(f.recorder, subject);
    malformed.entered();
    malformed.capture({ status: 503 } as never);
    malformed.settled();
    malformed.end();
    expect(f.sink.observed).not.toHaveBeenCalled();
  });
  it.each(['control', 'ownership'] as const)('P11 discards %s even after parsing', (reason) => {
    const f = fixture(),
      o = passiveAttempt(f.recorder, subject);
    o.entered();
    o.capture(success);
    o.settled();
    o.end(reason);
    expect(f.sink.discarded).toHaveBeenCalledWith(reason);
    expect(f.recorder.sizes.handles).toBe(0);
  });
  it.each(['begin', 'capture', 'settled', 'finish', 'discard'] as const)(
    'P12 isolates exception at %s',
    (method) => {
      const f = fixture(),
        o = passiveAttempt(f.recorder, subject);
      vi.spyOn(f.recorder, method).mockImplementation(() => {
        throw Error('telemetry');
      });
      expect(() => {
        o.entered();
        o.capture(success);
        o.settled();
        o.end(method === 'discard' ? 'control' : undefined);
      }).not.toThrow();
      f.clock.now = 900001;
      f.recorder.snapshot(subject);
      expect(f.recorder.sizes.handles).toBe(0);
    }
  );
  it('P12 isolates rejected asynchronous metric callbacks', async () => {
    const f = fixture();
    const notified = new Promise<void>(resolve => f.sink.discarded.mockImplementation(() => resolve()));
    f.sink.observed.mockRejectedValue(Error('sink'));
    f.observe();
    await notified;
    expect(f.sink.discarded).toHaveBeenCalledWith('telemetry');
  });
  it('P16/P17 repeated observations never acquire enforcing tickets or seed a new breaker', () => {
    const f = fixture(),
      breaker = new CircuitBreaker(() => 0);
    for (let i = 0; i < 10; i++) {
      const o = passiveAttempt(f.recorder, subject);
      o.entered();
      o.capture({ source: 'http', status: 503 });
      o.settled();
      o.end();
    }
    expect(breaker.sizes).toEqual({ entries: 0, tickets: 0 });
    expect(breaker.admit(subject).kind).toBe('ALLOW');
    expect(f.recorder.snapshot(subject)?.count).toBe(10);
  });
});
