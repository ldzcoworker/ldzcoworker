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
    f.store.startTrial(subject, t.ticket);
    f.store.finalizeTrial(subject, t.ticket, ok);
    expect(f.snap()).toMatchObject({ state: 'CLOSED', health: 'healthy', failures: 0 });
  });
  it.each([fail, neutral, { source: 'unknown' } as const])(
    'H09 trial completion %j reopens',
    (event) => {
      const f = fixture();
      const t = f.trial();
      f.store.startTrial(subject, t);
      f.store.finalizeTrial(subject, t, event);
      expect(f.snap()).toMatchObject({ state: 'OPEN', openUntil: 60000, failures: 3 });
    }
  );
  it('H28 distinguishes unused abandonment from in-flight finalization', () => {
    const f = fixture();
    f.store.abandonTrial(subject, f.trial());
    const t = f.ticket();
    expect(f.store.startTrial(subject, t)).toBe('current');
    expect(f.store.startTrial(subject, t)).toBe('ignored');
    f.store.finalizeTrial(subject, t);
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
  it('H10/H30 expired pending trial requires definitive abandonment before replacement', () => {
    const f = fixture();
    const old = f.trial();
    f.clock.now = 60000;
    expect(f.snap()).toMatchObject({ state: 'OPEN', openUntil: 90000 });
    f.clock.now = 90000;
    expect(f.store.admit(subject).kind).toBe('REJECT_OPEN');
    f.store.abandonTrial(subject, old);
    const t = f.ticket();
    expect(f.store.observe(subject, old, ok)).toBe('ignored');
    expect(f.snap()?.state).toBe('HALF_OPEN');
    f.store.startTrial(subject, t);
    f.store.finalizeTrial(subject, t, ok);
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
    expect(f.store.finalizeTrial(subject, t, ok)).toBe('ignored');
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
      expect(f.store.admit(subject).kind).toBe('REJECT_OPEN');
      expect(f.store.admit({ ...subject, modelId: 'other' })).toMatchObject({ reason: 'clock' });
      expect(f.snap()).toBeUndefined();
    }
    expect(f.store.abandonTrial(subject, t)).toBe('ignored');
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

describe('R1 exclusive invocation authority', () => {
  it.each(['pending', 'started'] as const)('R01-R04/R11/R22-R25/R32 retains %s authority under pressure', async phase => {
    const f = fixture({maxTickets: 1});
    const ticket = f.trial();
    if (phase === 'started') expect(f.store.startTrial(subject, ticket)).toBe('current');
    f.clock.now = 2_000_000;
    const contenders = await Promise.all(Array.from({length: 100}, async () => f.store.admit(subject)));
    expect(contenders.every(a => a.kind === 'REJECT_OPEN')).toBe(true);
    expect(f.store.admit({...subject, modelId: 'other'}).kind).toBe('BYPASS_UNAVAILABLE');
    expect(f.snap()?.openUntil).toBe(90000);
    expect(f.store.sizes).toEqual({entries: 1, tickets: 1});
    f.clock.now = NaN;
    expect(f.store.admit(subject).kind).toBe('REJECT_OPEN');
    f.clock.now = 2_000_001;
    if (phase === 'pending') expect(f.store.startTrial(subject, ticket)).toBe('unobservable');
    expect(f.store.startTrial(subject, ticket)).toBe('ignored');
    f.store.finalizeTrial(subject, ticket);
    expect(f.store.sizes.tickets).toBe(0);
  });

  it('R06-R10/R26/R30 only the original pending ticket can be abandoned', () => {
    const f = fixture(), g = fixture(), a = f.trial(), b = g.trial();
    expect(f.store.startTrial(subject, b)).toBe('ignored');
    expect(f.store.abandonTrial(subject, b)).toBe('ignored');
    expect(f.store.finalizeTrial(subject, a)).toBe('ignored');
    expect(f.store.abandonTrial(subject, a)).toBe('accepted');
    expect(f.store.abandonTrial(subject, a)).toBe('ignored');
    expect(f.snap()).toMatchObject({lastSuccess: undefined, lastFailure: 0, openUntil: 30000});
    expect(g.store.sizes.tickets).toBe(1);
    const replacement = f.ticket();
    f.store.startTrial(subject, replacement);
    expect(f.store.abandonTrial(subject, replacement)).toBe('ignored');
    expect(f.store.sizes.tickets).toBe(1);
  });

  it.each([ok, fail])('R12-R16/R20/R27 ignores early and expired %j', evidence => {
    const f = fixture(), ticket = f.trial();
    expect(f.store.startTrial(subject, ticket)).toBe('current');
    expect(f.store.observe(subject, ticket, evidence)).toBe('ignored');
    expect(f.store.finish(subject, ticket)).toBe('ignored');
    expect(f.store.admit(subject).kind).toBe('REJECT_OPEN');
    f.clock.now = 91000;
    expect(f.store.finalizeTrial(subject, ticket, evidence)).toBe('ignored');
    expect(f.snap()).toMatchObject({openUntil: 90000, lastFailure: 0, lastSuccess: undefined});
    const next = f.ticket();
    expect(f.store.finalizeTrial(subject, ticket, evidence)).toBe('ignored');
    expect(f.store.admit(subject).kind).toBe('REJECT_OPEN');
    f.store.abandonTrial(subject, next);
  });

  it('R25 a failing clock cannot bypass or strand a granted invocation', () => {
    let now = 0;
    const store = new CircuitBreaker(() => {
      if (now < 0) throw Error('clock unavailable');
      return now;
    });
    for (let i = 0; i < 3; i++) {
      const a = store.admit(subject);
      if (a.kind !== 'ALLOW') throw Error(a.kind);
      store.observe(subject, a.ticket, fail);
    }
    now = 30000;
    const a = store.admit(subject);
    if (a.kind !== 'ALLOW') throw Error(a.kind);
    now = -1;
    expect(store.admit(subject).kind).toBe('REJECT_OPEN');
    expect(store.startTrial(subject, a.ticket)).toBe('unobservable');
    expect(store.finalizeTrial(subject, a.ticket, ok)).toBe('ignored');
    expect(store.sizes.tickets).toBe(0);
    now = 60000;
    expect(store.snapshot(subject)?.lastSuccess).toBeUndefined();
  });

  it('R21/R28/R29/R31 finalization is definitive across revision and eviction', () => {
    const f = fixture(), ticket = f.trial();
    const other = {...subject, configRevision: 'next'};
    f.record(ok, other);
    f.store.startTrial(subject, ticket);
    f.store.finalizeTrial(subject, ticket);
    expect(f.store.observe(subject, ticket, ok)).toBe('ignored');
    f.clock.now = 2_000_000;
    expect(f.snap()?.health).toBe('unknown');
    f.record(fail);
    for (let i = 0; i < 500; i++) expect(f.store.finalizeTrial(subject, ticket, ok)).toBe('ignored');
    expect(f.store.sizes).toEqual({entries: 1, tickets: 0});
    expect(f.snap()?.failures).toBe(1);
  });
});


describe('R2 admission rejection attribution', () => {
  const rejection = (cause: string) => ({kind: 'REJECT_OPEN', reason: 'PROVIDER_ADMISSION_OPEN', cause});

  it('attributes ordinary cooldown and time-eligible trial capacity refusal', () => {
    const f = fixture({maxTickets: 1});
    f.opened();
    expect(f.store.admit(subject)).toEqual(rejection('OPEN_COOLDOWN'));
    f.ticket({...subject, modelId: 'other'});
    f.clock.now = 30000;
    expect(f.store.admit(subject)).toEqual(rejection('TRIAL_CAPACITY_UNAVAILABLE'));
  });

  it.each([false,true])('attributes occupied trial across expiry, clock failure and capacity (started=%s)', started => {
    const f = fixture({maxTickets:1});
    const t = f.trial();
    if (started) f.store.startTrial(subject, t);
    for (const now of [30000, 91000, 40000, NaN]) {
      f.clock.now = now;
      expect(f.store.admit(subject)).toEqual(rejection('TRIAL_OCCUPIED'));
    }
    f.clock.now = 92000;
    const foreign = fixture().trial();
    expect(f.store.abandonTrial(subject, foreign)).toBe('ignored');
    expect(f.store.admit(subject)).toEqual(rejection('TRIAL_OCCUPIED'));
    if (started) f.store.finalizeTrial(subject,t);
    else f.store.abandonTrial(subject,t);
    const replacement = f.ticket();
    expect(f.store.abandonTrial(subject,t)).toBe('ignored');
    expect(f.store.finalizeTrial(subject,t,ok)).toBe('ignored');
    expect(f.store.admit(subject)).toEqual(rejection('TRIAL_OCCUPIED'));
    f.store.abandonTrial(subject,replacement);
  });

  it('attributes from one clock sample without consulting a snapshot', () => {
    let samples=0;
    const store=new CircuitBreaker(() => { samples++; return 0; });
    for(let n=0;n<3;n++){
      const a=store.admit(subject);
      if(a.kind!=='ALLOW') throw Error(a.kind);
      store.observe(subject,a.ticket,fail);
    }
    store.snapshot=()=>{throw Error('unexpected snapshot');};
    const before=samples;
    expect(store.admit(subject)).toEqual(rejection('OPEN_COOLDOWN'));
    expect(samples-before).toBe(1);
  });
});

