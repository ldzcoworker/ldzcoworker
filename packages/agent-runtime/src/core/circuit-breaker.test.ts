import { describe, it, expect } from 'vitest';
import { CircuitBreaker, admitIfAvailable } from './circuit-breaker.js';
import type { HealthEvidence, ProviderSubject } from './provider-health.js';

const subject: ProviderSubject = {
  organizationId: 'org',
  providerConfigId: 'config',
  configRevision: 'rev1',
  modelId: 'model',
  providerType: 'qwen',
};
const fail = { source: 'http', status: 503 } as const;
const ok = { source: 'response', result: 'parsed_success' } as const;
const neutral = { source: 'local', reason: 'budget' } as const;

function fixture(options: ConstructorParameters<typeof CircuitBreaker>[1] = {}) {
  const clock = { now: 0 };
  const store = new CircuitBreaker(() => clock.now, options);
  function ticket(s = subject) {
    const result = store.admit(s);
    if (result.kind !== 'ALLOW') throw Error(result.kind);
    return result.ticket;
  }
  function record(event: HealthEvidence, s = subject) {
    return store.observe(s, ticket(s), event);
  }
  function opened() {
    for (let i = 0; i < 3; i++) record(fail);
  }
  function trial() {
    opened();
    clock.now = 30000;
    return ticket();
  }
  return { clock, store, ticket, record, opened, trial, snap: () => store.snapshot(subject) };
}

describe('bounded process-local provider admission', () => {
  it('H01/H02 applies concurrent CLOSED observations in completion order', () => {
    for (const order of [
      [fail, ok, fail],
      [ok, fail, fail],
      [fail, fail, ok],
    ]) {
      const f = fixture();
      const tickets = [f.ticket(), f.ticket(), f.ticket()];
      order.forEach((event, i) => f.store.observe(subject, tickets[2 - i]!, event));
      expect(f.snap()?.failures).toBe(2 - order.indexOf(ok));
    }
  });
  it('H01/H04/H06 opens exactly at threshold and vetoes without extending cooldown', () => {
    const f = fixture();
    f.record(fail);
    f.record(fail);
    f.record(neutral);
    expect(f.snap()).toMatchObject({ state: 'CLOSED', failures: 2 });
    f.record(fail);
    f.clock.now = 29999;
    for (let i = 0; i < 500; i++) expect(f.store.admit(subject).kind).toBe('REJECT_OPEN');
    expect(f.snap()).toMatchObject({ failures: 3, openUntil: 30000 });
    f.clock.now++;
    expect(f.store.admit(subject)).toMatchObject({ trial: true });
  });
  it('H07/H08 grants one synchronous trial and closes only on its success', async () => {
    const f = fixture();
    f.opened();
    f.clock.now = 30001;
    const outcomes = await Promise.all(
      Array.from({ length: 8 }, () => Promise.resolve().then(() => f.store.admit(subject)))
    );
    expect(outcomes.filter((x) => x.kind === 'REJECT_OPEN')).toHaveLength(7);
    const t = outcomes[0]!;
    if (t.kind !== 'ALLOW') throw Error();
    expect(f.store.admit(subject).kind).toBe('REJECT_OPEN');
    f.store.observe(subject, t.ticket, ok);
    expect(f.snap()).toMatchObject({ state: 'CLOSED', health: 'healthy', failures: 0 });
  });
  it.each([fail, neutral, { source: 'unknown' } as const])(
    'H09 trial completion %j reopens',
    (event) => {
      const f = fixture();
      const t = f.trial();
      f.store.observe(subject, t, event);
      expect(f.snap()).toMatchObject({ state: 'OPEN', openUntil: 60000, failures: 3 });
    }
  );
  it('H28 distinguishes unused abandonment from in-flight finalization', () => {
    const f = fixture();
    f.store.finish(subject, f.trial());
    const t = f.ticket();
    expect(f.store.startTrial(subject, t)).toBe(true);
    expect(f.store.startTrial(subject, t)).toBe(false);
    f.store.finish(subject, t);
    expect(f.snap()?.openUntil).toBe(60000);
    expect(f.store.finish(subject, t)).toBe('ignored');
  });
  it('H10 rejects duplicate, forged, wrong-subject, cross-store and stale epoch observations', () => {
    const f = fixture(),
      g = fixture();
    const stale = f.ticket(),
      t = f.ticket();
    for (const wrong of [Symbol(), g.ticket(), null as unknown as symbol])
      expect(f.store.observe(subject, wrong, fail)).toBe('ignored');
    expect(f.store.observe({ ...subject, modelId: 'other' }, t, fail)).toBe('ignored');
    f.store.observe(subject, t, fail);
    expect(f.store.observe(subject, t, fail)).toBe('ignored');
    const success = f.ticket();
    f.store.observe(subject, success, ok);
    f.record(fail);
    expect(f.store.observe(subject, success, ok)).toBe('ignored');
    expect(f.snap()?.failures).toBe(1);
    f.record(fail);
    f.record(fail);
    expect(f.store.observe(subject, stale, ok)).toBe('ignored');
    expect(f.snap()?.state).toBe('OPEN');
  });
  it('H10/H30 expiry before transport permits a replacement after cooldown', () => {
    const f = fixture();
    const old = f.trial();
    f.clock.now = 60000;
    expect(f.snap()).toMatchObject({ state: 'OPEN', openUntil: 90000 });
    f.clock.now = 90000;
    const t = f.ticket();
    expect(f.store.observe(subject, old, ok)).toBe('ignored');
    expect(f.snap()?.state).toBe('HALF_OPEN');
    f.store.observe(subject, t, ok);
    expect(f.snap()?.health).toBe('healthy');
  });
  it('H30 expiry during transport retains the slot until actual finalization', () => {
    const f = fixture();
    const t = f.trial();
    f.store.startTrial(subject, t);
    f.clock.now = 1200000;
    expect(f.store.admit(subject).kind).toBe('REJECT_OPEN');
    expect(f.store.sizes.tickets).toBe(1);
    expect(f.store.observe(subject, t, ok)).toBe('ignored');
    expect(f.store.sizes.tickets).toBe(0);
    expect(f.snap()?.health).not.toBe('healthy');
    expect(f.store.admit(subject).kind).toBe('ALLOW');
  });
  it('H11/H12/H13 isolates every identity field and delimiter collisions', () => {
    const f = fixture();
    const t = f.ticket();
    const rotated = { ...subject, configRevision: 'rev2' };
    f.record(ok, rotated);
    f.store.observe(subject, t, fail);
    f.record(fail);
    f.record(fail);
    for (const s of [
      rotated,
      { ...subject, organizationId: 'other' },
      { ...subject, providerConfigId: 'other' },
      { ...subject, providerType: 'openai' as const },
      { ...subject, modelId: 'other' },
    ])
      expect(f.store.admit(s).kind).toBe('ALLOW');
    expect(f.store.admit({ ...subject }).kind).toBe('REJECT_OPEN');
    expect(f.store.snapshot(rotated)?.failures).toBe(0);
    const a = { ...subject, providerConfigId: 'a|b', configRevision: 'c' },
      b = { ...subject, providerConfigId: 'a', configRevision: 'b|c' };
    f.record(fail, a);
    expect(f.store.snapshot(b)?.failures).toBe(0);
  });
  it('H14 bounds pending tickets and does not evict open or occupied tenant entries', () => {
    const f = fixture({ perOrganization: 4, maxTickets: 8 });
    f.opened();
    for (let i = 0; i < 3; i++) f.ticket({ ...subject, modelId: String(i) });
    for (let i = 3; i < 600; i++)
      expect(f.store.admit({ ...subject, modelId: String(i) }).kind).toBe('BYPASS_UNAVAILABLE');
    expect(f.store.sizes).toEqual({ entries: 4, tickets: 3 });
    for (let i = 0; i < 5; i++) f.ticket({ ...subject, organizationId: 'spare' });
    for (let i = 0; i < 600; i++)
      expect(f.store.admit({ ...subject, organizationId: 'spare' }).kind).toBe(
        'BYPASS_UNAVAILABLE'
      );
    expect(f.store.sizes).toEqual({ entries: 5, tickets: 8 });
    expect(f.store.capacityBypasses).toBe(1197);
    expect(f.store.admit(subject).kind).toBe('REJECT_OPEN');
  });
  it('H14/H15 evicts quiescent entries, expires tickets and rejects old incarnations', () => {
    const f = fixture({ maxEntries: 64, perOrganization: 4 });
    const old = f.ticket();
    f.clock.now = 900000;
    expect(f.snap()?.health).toBe('unknown');
    expect(f.store.sizes.entries).toBe(0);
    f.record(fail);
    expect(f.store.observe(subject, old, ok)).toBe('ignored');
    expect(f.snap()?.failures).toBe(1);
    for (let i = 0; i < 800; i++) f.record(ok, { ...subject, organizationId: 'org' + i });
    expect(f.store.sizes).toEqual({ entries: 64, tickets: 0 });
    expect(f.snap()?.health).toBe('unknown');
    expect(fixture().snap()?.health).toBe('unknown');
  });
  it('H16 bypasses absent store or malformed subject without observation authority', () => {
    const f = fixture();
    expect(admitIfAvailable(undefined, subject)).toEqual({
      kind: 'BYPASS_UNAVAILABLE',
      reason: 'unavailable',
    });
    for (const value of ['', undefined, 'x'.repeat(129), 'https://secret', 'a b'])
      expect(f.store.admit({ ...subject, configRevision: value as string })).toEqual({
        kind: 'BYPASS_UNAVAILABLE',
        reason: 'identity',
      });
    expect(f.store.sizes.entries).toBe(0);
  });
  it('H06/H16 refuses invalid or regressing elapsed time and recovers', () => {
    const f = fixture();
    const t = f.trial();
    for (const now of [29, NaN, Infinity, -1, Number.MAX_VALUE]) {
      f.clock.now = now;
      expect(f.store.admit(subject)).toMatchObject({ reason: 'clock' });
      expect(f.snap()).toBeUndefined();
    }
    expect(f.store.finish(subject, t)).toBe('ignored');
    f.clock.now = 60000;
    expect(f.store.admit(subject)).toMatchObject({ trial: true });
  });
  it('H17/H18/H30 snapshots distinguish unknown, healthy, degraded and stale without admission', () => {
    const f = fixture();
    for (let i = 0; i < 100; i++) expect(f.snap()?.health).toBe('unknown');
    expect(f.store.sizes.entries).toBe(0);
    f.record(neutral);
    expect(f.snap()?.health).toBe('unknown');
    f.record(ok);
    const view = f.snap()!;
    expect(Object.isFrozen(view)).toBe(true);
    expect(view.health).toBe('healthy');
    f.record(fail);
    expect(view.failures).toBe(0);
    f.clock.now = 120000;
    expect(f.snap()).toMatchObject({ health: 'degraded', stale: true, reason: 'service_error' });
    const t = f.ticket();
    expect(
      f.store.observe(subject, t, { source: 'local', reason: 'raw' } as unknown as HealthEvidence)
    ).toBe('ignored');
    expect(f.snap()?.reason).toBe('service_error');
  });
  it('H14 rejects unsafe option ranges', () => {
    for (const options of [
      { threshold: 1 },
      { threshold: 3.5 },
      { maxEntries: 10 },
      { perOrganization: 0 },
      { maxTickets: 0 },
      { trialMs: 0 },
      { cooldownMs: 999 },
      { retentionMs: 120000, trialMs: 120000 },
    ])
      expect(() => fixture(options)).toThrow(RangeError);
  });
});
