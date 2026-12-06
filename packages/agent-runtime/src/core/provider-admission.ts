import type { ProviderConfigBinding } from '@ai-coworker/shared';
import { CircuitBreaker } from './circuit-breaker.js';
import { classifyHealth, type HealthEvidence } from './provider-health.js';
import { FallbackAdmissionError } from './provider-frontier.js';

export const admissionEvents = [
  'allowed',
  'OPEN_COOLDOWN',
  'TRIAL_OCCUPIED',
  'TRIAL_CAPACITY_UNAVAILABLE',
  'bypass',
  'trial_granted',
  'trial_started',
  'trial_abandoned',
  'trial_finalized',
  'discarded',
  'success',
  'service_failure',
  'configuration',
  'local',
] as const;
export type AdmissionEvent = (typeof admissionEvents)[number];
type Grant = Extract<ReturnType<CircuitBreaker['admit']>, { kind: 'ALLOW' }>;

// One instance per selected adapter. Only the breaker owns admission and expiry.
export class ProviderAdmissionAttempt {
  private grant?: Grant;
  private sendPending = false;
  private enteredTransport = false;
  private transportDone = false;
  private ended = false;
  private publish = false;
  private evidence?: HealthEvidence;

  constructor(
    private readonly store: CircuitBreaker,
    private readonly binding: ProviderConfigBinding,
    private readonly sink: (event: AdmissionEvent) => void
  ) {}

  private event(value: AdmissionEvent) {
    try {
      const result: unknown = this.sink(value);
      if (result) void Promise.resolve(result).catch(() => {});
    } catch {
      /* optional telemetry */
    }
  }
  admit() {
    if (this.binding.status !== 'verified') {
      this.event('bypass');
      return;
    }
    let decision: ReturnType<CircuitBreaker['admit']>;
    try {
      decision = this.store.admit(this.binding);
    } catch {
      this.event('bypass');
      return;
    }
    if (decision.kind === 'REJECT_OPEN') {
      this.event(decision.cause);
      throw new FallbackAdmissionError(decision.reason);
    }
    if (decision.kind === 'BYPASS_UNAVAILABLE') {
      this.event('bypass');
      return;
    }
    this.grant = decision;
    this.event(decision.trial ? 'trial_granted' : 'allowed');
  }

  // Wrap the original selected send, inside the runtime-facing Promise.race.
  async send<T>(invoke: () => Promise<T>): Promise<T> {
    this.sendPending = true;
    try {
      return await invoke();
    } finally {
      this.sendPending = false;
      this.retireIfReady();
    }
  }

  entered() {
    this.enteredTransport = true;
    if (this.grant?.trial && this.binding.status === 'verified') {
      try {
        if (this.store.startTrial(this.binding, this.grant.ticket) === 'ignored') return;
      } catch {
        return;
      }
      this.event('trial_started');
    }
  }
  capture(evidence: HealthEvidence) {
    if (!this.ended) this.evidence = evidence;
  }
  settled() {
    this.transportDone = true;
    this.retireIfReady();
  }

  // Called after the existing owner check, or without authority on runner unwind.
  complete(owned: boolean) {
    if (this.ended) return;
    this.ended = true;
    this.publish = owned && !this.sendPending;
    this.retireIfReady();
  }
  private retireIfReady() {
    const grant = this.grant;
    if (!grant || !this.ended || this.binding.status !== 'verified') return;
    if (this.enteredTransport ? !this.transportDone : this.sendPending) return;
    this.grant = undefined;
    const subject = this.binding;
    const evidence = this.publish && this.enteredTransport ? this.evidence : undefined;
    const kind = evidence && classifyHealth(evidence).kind;
    const trusted = kind && kind !== 'unknown' ? evidence : undefined;
    let result;
    try {
      result = grant.trial
        ? this.enteredTransport
          ? this.store.finalizeTrial(subject, grant.ticket, trusted)
          : this.store.abandonTrial(subject, grant.ticket)
        : trusted
          ? this.store.observe(subject, grant.ticket, trusted)
          : this.store.finish(subject, grant.ticket);
    } catch {
      this.event('discarded');
      return;
    }
    if (grant.trial) this.event(this.enteredTransport ? 'trial_finalized' : 'trial_abandoned');
    if (this.enteredTransport)
      this.event(
        result === 'accepted' && trusted && kind && kind !== 'unknown' ? kind : 'discarded'
      );
  }
}
