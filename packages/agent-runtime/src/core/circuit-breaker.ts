import {
  classifyHealth,
  subjectKey,
  type HealthEvidence,
  type HealthObservation,
  type ProviderSubject,
} from './provider-health.js';

const defaults = Object.freeze({
  threshold: 3,
  cooldownMs: 30_000,
  trialMs: 30_000,
  retentionMs: 900_000,
  maxEntries: 1024,
  perOrganization: 64,
  maxTickets: 1024,
});
type Options = { [K in keyof typeof defaults]: number };
type Phase = 'CLOSED' | 'OPEN' | 'HALF_OPEN';
type Admission =
  | { kind: 'ALLOW'; ticket: symbol; trial: boolean }
  | { kind: 'REJECT_OPEN'; reason: 'PROVIDER_ADMISSION_OPEN' }
  | { kind: 'BYPASS_UNAVAILABLE'; reason: 'capacity' | 'identity' | 'clock' | 'unavailable' };

interface Entry {
  organization: string;
  state: Phase;
  epoch: symbol;
  failures: number;
  touched: number;
  openUntil: number;
  outstanding: number;
  trial?: symbol;
  successAt?: number;
  failureAt?: number;
  observedAt?: number;
  reason?: HealthObservation['reason'];
}
interface Pending {
  key: string;
  entry: Entry;
  epoch: symbol;
  expires: number;
  live: boolean;
}

function validate(o: Options) {
  const ranges: Record<keyof Options, [number, number]> = {
    threshold: [2, 10],
    cooldownMs: [1000, 300000],
    trialMs: [1000, 120000],
    retentionMs: [120000, 3600000],
    maxEntries: [64, 4096],
    perOrganization: [4, Math.min(256, o.maxEntries)],
    maxTickets: [1, 4096],
  };
  for (const k of Object.keys(ranges) as (keyof Options)[]) {
    const [min, max] = ranges[k];
    if (!Number.isInteger(o[k]) || o[k] < min || o[k] > max)
      throw new RangeError('Invalid breaker option: ' + k);
  }
  if (o.retentionMs <= o.cooldownMs + o.trialMs) throw new RangeError('Insufficient retention');
}

const reject = (): Admission => ({ kind: 'REJECT_OPEN', reason: 'PROVIDER_ADMISSION_OPEN' });
function open(entry: Entry, until: number) {
  entry.epoch = Symbol();
  entry.state = 'OPEN';
  entry.openUntil = until;
}

export class CircuitBreaker {
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Map<symbol, Pending>();
  private readonly options: Options;
  private lastTime = 0;
  private capacityDrops = 0;

  get capacityBypasses() {
    return this.capacityDrops;
  }

  private bypassCapacity(): Admission {
    this.capacityDrops = Math.min(Number.MAX_SAFE_INTEGER, this.capacityDrops + 1);
    return { kind: 'BYPASS_UNAVAILABLE', reason: 'capacity' };
  }

  constructor(
    private readonly clock: () => number,
    options: Partial<Options> = {}
  ) {
    this.options = { ...defaults, ...options };
    validate(this.options);
  }

  get sizes() {
    return { entries: this.entries.size, tickets: this.pending.size };
  }

  private time() {
    const now = this.clock();
    if (!Number.isFinite(now) || now < this.lastTime || now > Number.MAX_SAFE_INTEGER - 3600000)
      return undefined;
    this.lastTime = now;
    return now;
  }

  private retire(ticket: symbol, p: Pending) {
    this.pending.delete(ticket);
    p.entry.outstanding--;
    if (p.entry.trial === ticket) delete p.entry.trial;
  }

  // An expired live trial loses observation authority but holds the slot until finish.
  private maintain(now: number) {
    for (const [ticket, p] of this.pending) {
      if (now < p.expires) continue;
      if (p.entry.trial === ticket && p.entry.state === 'HALF_OPEN')
        open(p.entry, p.expires + this.options.cooldownMs);
      if (!p.live) this.retire(ticket, p);
    }
    for (const [key, e] of this.entries) {
      if (!e.outstanding && now >= e.openUntil && now - e.touched >= this.options.retentionMs)
        this.entries.delete(key);
    }
  }

  private allocate(key: string, organization: string, now: number) {
    let tenantSize = 0;
    let oldest: [string, Entry] | undefined;
    let tenantOldest: [string, Entry] | undefined;
    for (const item of this.entries) {
      const e = item[1];
      if (e.organization === organization) tenantSize++;
      if (e.outstanding || e.state !== 'CLOSED') continue;
      if (!oldest || e.touched < oldest[1].touched) oldest = item;
      if (e.organization === organization && (!tenantOldest || e.touched < tenantOldest[1].touched))
        tenantOldest = item;
    }
    const tenantFull = tenantSize >= this.options.perOrganization;
    if (tenantFull || this.entries.size >= this.options.maxEntries) {
      const victim = tenantFull ? tenantOldest : oldest;
      if (!victim) return undefined;
      this.entries.delete(victim[0]);
    }
    const entry: Entry = {
      organization,
      state: 'CLOSED',
      epoch: Symbol(),
      failures: 0,
      touched: now,
      openUntil: 0,
      outstanding: 0,
    };
    this.entries.set(key, entry);
    return entry;
  }

  admit(subject: ProviderSubject): Admission {
    const key = subjectKey(subject);
    if (!key) return { kind: 'BYPASS_UNAVAILABLE', reason: 'identity' };
    const now = this.time();
    if (now === undefined) return { kind: 'BYPASS_UNAVAILABLE', reason: 'clock' };
    this.maintain(now);
    let e = this.entries.get(key);
    if (e && (e.trial || now < e.openUntil)) return reject();
    if (this.pending.size >= this.options.maxTickets) {
      if (e?.state === 'OPEN') return reject();
      return this.bypassCapacity();
    }
    e ??= this.allocate(key, subject.organizationId, now);
    if (!e) return this.bypassCapacity();
    const trial = e.state === 'OPEN';
    const ticket = Symbol();
    if (trial) {
      e.state = 'HALF_OPEN';
      e.epoch = Symbol();
      e.trial = ticket;
    }
    e.touched = now;
    e.outstanding++;
    this.pending.set(ticket, {
      key,
      entry: e,
      epoch: e.epoch,
      live: false,
      expires: now + (trial ? this.options.trialMs : this.options.retentionMs),
    });
    return { kind: 'ALLOW', trial, ticket };
  }

  // Call immediately before entering a real trial invocation. No transport is started here.
  startTrial(subject: ProviderSubject, ticket: symbol) {
    const now = this.time();
    if (now === undefined) return false;
    this.maintain(now);
    const p = this.pending.get(ticket);
    if (
      !p ||
      p.key !== subjectKey(subject) ||
      p.entry.trial !== ticket ||
      p.epoch !== p.entry.epoch ||
      p.live
    )
      return false;
    p.live = true;
    return true;
  }

  observe(subject: ProviderSubject, ticket: symbol, evidence: HealthEvidence) {
    const observation = classifyHealth(evidence);
    if (observation.kind === 'unknown' && evidence?.source !== 'unknown') return 'ignored';
    return this.complete(subject, ticket, observation);
  }

  // Before dispatch this relinquishes an unused trial immediately. After startTrial it
  // signals transport finalization without trusted evidence and requires a full cooldown.
  finish(subject: ProviderSubject, ticket: symbol) {
    return this.complete(subject, ticket, undefined);
  }

  private complete(
    subject: ProviderSubject,
    ticket: symbol,
    observation: HealthObservation | undefined
  ) {
    const now = this.time();
    if (now !== undefined) this.maintain(now);
    const p = this.pending.get(ticket);
    if (!p || p.key !== subjectKey(subject)) return 'ignored';
    const e = p.entry;
    this.retire(ticket, p);
    if (now === undefined) {
      if (e.epoch === p.epoch && e.state === 'HALF_OPEN')
        open(e, this.lastTime + this.options.cooldownMs);
      return 'ignored';
    }
    if (e.epoch !== p.epoch) return 'ignored';
    e.touched = now;
    if (observation) {
      e.reason = observation.reason;
      e.observedAt = now;
    }
    if (observation?.kind === 'success') {
      e.successAt = now;
      e.failures = 0;
      if (e.state === 'HALF_OPEN') e.epoch = Symbol();
      e.state = 'CLOSED';
      e.openUntil = 0;
    } else if (observation?.kind === 'service_failure') {
      e.failureAt = now;
      e.failures = Math.min(this.options.threshold, e.failures + 1);
      if (e.state === 'HALF_OPEN' || e.failures === this.options.threshold)
        open(e, now + this.options.cooldownMs);
    } else if (e.state === 'HALF_OPEN') {
      open(e, !observation && !p.live ? now : now + this.options.cooldownMs);
    }
    return 'accepted';
  }

  // Read performs expiry maintenance only; times are process-local elapsed milliseconds.
  snapshot(subject: ProviderSubject) {
    const key = subjectKey(subject);
    const now = this.time();
    if (!key || now === undefined) return undefined;
    this.maintain(now);
    const e = this.entries.get(key);
    const state = e?.state ?? 'CLOSED';
    const health =
      state !== 'CLOSED'
        ? state
        : e?.failures
          ? 'degraded'
          : e?.successAt !== undefined
            ? 'healthy'
            : 'unknown';
    return Object.freeze({
      scope: 'process-local',
      state,
      health,
      failures: e?.failures ?? 0,
      stale: e?.observedAt !== undefined && now - e.observedAt >= 120000,
      lastSuccess: e?.successAt,
      lastFailure: e?.failureAt,
      observedAt: e?.observedAt,
      reason: e?.reason,
      openUntil: state === 'OPEN' ? e?.openUntil : undefined,
    });
  }
}

export function admitIfAvailable(
  store: CircuitBreaker | undefined,
  subject: ProviderSubject
): Admission {
  return store?.admit(subject) ?? { kind: 'BYPASS_UNAVAILABLE', reason: 'unavailable' };
}
