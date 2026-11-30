import type { ProviderConfigBinding } from '@ai-coworker/shared';
import {
  classifyHealth,
  subjectKey,
  type ProviderSubject,
  type HealthEvidence,
  type HealthObservation,
} from './provider-health.js';

export type PassiveDiscard =
  'binding' | 'capacity' | 'expired' | 'clock' | 'unknown' | 'control' | 'ownership' | 'telemetry';
export interface PassiveSink {
  observed(provider: ProviderSubject['providerType'], kind: HealthObservation['kind']): void;
  discarded(reason: PassiveDiscard): void;
}

// No execution error crosses this boundary. A mistakenly async sink is never awaited.
function optional<T>(call: () => T, failed?: () => void): T | undefined {
  try {
    const result = call();
    if (
      result &&
      (typeof result === 'object' || typeof result === 'function') &&
      'then' in result &&
      typeof result.then === 'function'
    ) {
      void Promise.resolve(result).catch(() => {
        if (failed) optional(failed);
      });
      return undefined;
    }
    return result;
  } catch {
    if (failed) optional(failed);
    return undefined;
  }
}

interface Entry {
  active: number;
  last: number;
  count: number;
  kind?: HealthObservation['kind'];
  org: string;
}
interface Handle {
  key: string;
  provider: ProviderSubject['providerType'];
  expires: number;
  evidence?: HealthObservation;
  settled: boolean;
}
const limits = { subjects: 1024, tenant: 64, handles: 1024, ttl: 900000, lifetime: 30000 };

export class PassiveProviderRecorder {
  private entries = new Map<string, Entry>();
  private handles = new Map<symbol, Handle>();
  private lastTime = 0;
  private readonly bounds: typeof limits;
  constructor(
    private readonly sink: PassiveSink,
    private readonly clock = () => performance.now(),
    bounds: Partial<typeof limits> = {}
  ) {
    this.bounds = { ...limits, ...bounds };
    for (const key of Object.keys(limits) as (keyof typeof limits)[]) {
      const value = this.bounds[key];
      if (!Number.isSafeInteger(value) || value < 1 || value > limits[key])
        throw new RangeError('Invalid passive recorder bound');
    }
  }

  report(reason: PassiveDiscard) {
    optional(() => this.sink.discarded(reason));
  }

  private release(id: symbol, h: Handle) {
    this.handles.delete(id);
    const entry = this.entries.get(h.key);
    if (entry) entry.active--;
  }
  private maintain() {
    const now = this.clock();
    if (!Number.isFinite(now) || now < this.lastTime || now > Number.MAX_SAFE_INTEGER - limits.ttl)
      return undefined;
    this.lastTime = now;
    for (const [id, h] of this.handles)
      if (now >= h.expires) {
        this.release(id, h);
        this.report('expired');
      }
    for (const [key, entry] of this.entries)
      if (!entry.active && now - entry.last >= this.bounds.ttl) this.entries.delete(key);
    return now;
  }

  begin(binding: ProviderConfigBinding | undefined): symbol | undefined {
    const key =
      binding?.status === 'verified' &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
        binding.configRevision
      ) &&
      subjectKey(binding);
    if (!key || binding?.status !== 'verified') {
      this.report('binding');
      return;
    }
    const now = this.maintain();
    if (now === undefined) {
      this.report('clock');
      return;
    }
    let entry = this.entries.get(key);
    if (
      this.handles.size >= this.bounds.handles ||
      (!entry &&
        (this.entries.size >= this.bounds.subjects ||
          [...this.entries.values()].filter((e) => e.org === binding.organizationId).length >=
            this.bounds.tenant))
    ) {
      this.report('capacity');
      return;
    }
    if (!entry) {
      entry = { active: 0, last: now, count: 0, org: binding.organizationId };
      this.entries.set(key, entry);
    }
    entry.active++;
    entry.last = now;
    const id = Symbol();
    this.handles.set(id, {
      key,
      provider: binding.providerType,
      expires: now + this.bounds.lifetime,
      settled: false,
    });
    return id;
  }
  capture(id: symbol, evidence: HealthEvidence) {
    const h = this.handles.get(id);
    if (h) h.evidence = classifyHealth(evidence);
  }
  settled(id: symbol) {
    const h = this.handles.get(id);
    if (h) h.settled = true;
  }
  discard(id: symbol, reason: PassiveDiscard) {
    const h = this.handles.get(id);
    if (h) {
      this.release(id, h);
      this.report(reason);
    }
  }
  finish(id: symbol) {
    const now = this.maintain(),
      h = this.handles.get(id);
    if (!h) return;
    if (now === undefined) {
      this.discard(id, 'clock');
      return;
    }
    if (!h.settled || !h.evidence || h.evidence.kind === 'unknown') {
      this.discard(id, 'unknown');
      return;
    }
    this.release(id, h);
    const e = this.entries.get(h.key)!;
    e.count = Math.min(Number.MAX_SAFE_INTEGER, e.count + 1);
    e.last = now;
    e.kind = h.evidence.kind;
    optional(
      () => this.sink.observed(h.provider, h.evidence!.kind),
      () => this.report('telemetry')
    );
  }
  get sizes() {
    return { subjects: this.entries.size, handles: this.handles.size };
  }
  snapshot(subject: ProviderSubject) {
    if (this.maintain() === undefined) return;
    const e = this.entries.get(subjectKey(subject) ?? '');
    return e && Object.freeze({ count: e.count, kind: e.kind, last: e.last });
  }
}

// One resolved v2 adapter is used for one physical iteration. The bridge retains only
// a ticket and safe identity; late callbacks after discard cannot reopen a handle.
export function passiveAttempt(
  recorder: PassiveProviderRecorder,
  binding: ProviderConfigBinding | undefined
) {
  let ticket: symbol | undefined,
    retired = false;
  const fault = () => {
    retired = true;
    if (ticket) optional(() => recorder.discard(ticket!, 'telemetry'));
  };
  return {
    entered() {
      if (!retired && !ticket) ticket = optional(() => recorder.begin(binding), fault);
    },
    capture(evidence: HealthEvidence) {
      if (!retired && ticket) optional(() => recorder.capture(ticket!, evidence), fault);
    },
    settled() {
      if (!retired && ticket) optional(() => recorder.settled(ticket!), fault);
    },
    end(reason?: 'ownership' | 'control') {
      if (retired) return;
      retired = true;
      if (ticket)
        optional(
          () => (reason ? recorder.discard(ticket!, reason) : recorder.finish(ticket!)),
          fault
        );
    },
  };
}
export type PassiveAttempt = ReturnType<typeof passiveAttempt>;
