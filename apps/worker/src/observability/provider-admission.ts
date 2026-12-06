import { Counter } from 'prom-client';
import { admissionEvents, type AdmissionEvent } from '@ai-coworker/agent-runtime';
import { registry } from './metrics.js';

let counter: Counter<'event'> | undefined;
export function admissionMetrics() {
  return (event: AdmissionEvent) => {
    if (!admissionEvents.includes(event)) return;
    counter ??= new Counter({
      name: 'ai_coworker_provider_admission_events_total',
      help: 'Process-local enforcing admission, trial lifecycle and attributable outcomes.',
      labelNames: ['event'],
      registers: [registry],
    });
    counter.inc({ event });
  };
}
