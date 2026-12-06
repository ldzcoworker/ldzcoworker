import { expect, it } from 'vitest';
import { CircuitBreaker } from './circuit-breaker.js';
import { ProviderAdmissionAttempt, type AdmissionEvent } from './provider-admission.js';

const binding = {
  status: 'verified',
  providerType: 'qwen',
  organizationId: 'o',
  providerConfigId: 'p',
  configRevision: 'r',
  modelId: 'm',
} as const;

it('retires once when transport and runtime complete more than once', async () => {
  const store = new CircuitBreaker(() => 0);
  const events: AdmissionEvent[] = [];
  const attempt = new ProviderAdmissionAttempt(store, binding, (event) => {
    events.push(event);
  });
  attempt.admit();
  await attempt.send(async () => {
    attempt.entered();
    attempt.capture({ source: 'response', result: 'parsed_success' });
    attempt.settled();
  });
  attempt.complete(true);
  attempt.settled();
  attempt.complete(false);
  expect(events).toEqual(['allowed', 'success']);
  expect(store.sizes.tickets).toBe(0);
});

it('preserves the original send exception when an asynchronous sink rejects', async () => {
  const store = new CircuitBreaker(() => 0);
  const attempt = new ProviderAdmissionAttempt(store, binding, async () => {
    throw Error('sink');
  });
  const original = Error('send');
  attempt.admit();
  await expect(
    attempt.send(async () => {
      throw original;
    })
  ).rejects.toBe(original);
  attempt.complete(false);
  expect(store.sizes.tickets).toBe(0);
});
