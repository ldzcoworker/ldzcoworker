import { describe, expect, it } from 'vitest';
import { classifyHealth, type HealthEvidence, type HealthObservation } from './provider-health.js';

const rows: [string, HealthEvidence, HealthObservation['kind'], HealthObservation['reason']][] = [
  ['parsed success', { source: 'response', result: 'parsed_success' }, 'success', 'parsed_success'],
  // Usage is deliberately outside this API. Both 429 cases provide identical health evidence.
  ['metered 429', { source: 'http', status: 429 }, 'service_failure', 'rate_limit'],
  ['unmetered 429', { source: 'http', status: 429 }, 'service_failure', 'rate_limit'],
];
for (const status of [500, 502, 503, 504])
  rows.push([String(status), { source: 'http', status }, 'service_failure', 'service_error']);
for (const reason of ['timeout', 'refused', 'response_loss'] as const)
  rows.push([reason, { source: 'transport', reason }, 'service_failure', reason]);
for (const status of [401, 403])
  rows.push([String(status), { source: 'http', status }, 'configuration', 'auth']);
rows.push(['400', { source: 'http', status: 400 }, 'local', 'invalid_request']);
for (const reason of [
  'invalid_config',
  'missing_credential',
  'decrypt',
  'unsupported_model',
] as const)
  rows.push([reason, { source: 'local', reason }, 'configuration', reason]);
for (const reason of [
  'invalid_request',
  'model_storage',
  'budget',
  'ceiling',
  'tool_restriction',
  'admission_open',
  'cancelled',
  'shutdown',
  'deadline',
  'ownership',
] as const)
  rows.push([reason, { source: 'local', reason }, 'local', reason]);
rows.push(
  [
    'remote unsupported model',
    { source: 'response', result: 'unsupported_model' },
    'configuration',
    'unsupported_model',
  ],
  [
    'remote invalid request',
    { source: 'response', result: 'invalid_request' },
    'local',
    'invalid_request',
  ],
  [
    'malformed response',
    { source: 'response', result: 'malformed' },
    'service_failure',
    'malformed',
  ],
  ['insufficient evidence', { source: 'unknown' }, 'unknown', 'unknown']
);

describe('H03/H20/H29 passive health evidence', () => {
  it.each(rows)('%s', (_label, evidence, kind, reason) => {
    expect(classifyHealth(evidence)).toEqual({ kind, reason });
  });
  it('drops raw errors, status-like storage exceptions and unrecognized reasons', () => {
    for (const input of [
      null,
      { status: 503 },
      new Error('credential'),
      { source: 'transport', reason: 'Bearer private' },
    ])
      expect(classifyHealth(input as HealthEvidence)).toEqual({
        kind: 'unknown',
        reason: 'unknown',
      });
  });
});
