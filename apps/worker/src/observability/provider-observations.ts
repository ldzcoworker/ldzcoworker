import { Counter } from 'prom-client';
import { PassiveProviderRecorder, type PassiveSink } from '@ai-coworker/agent-runtime';
import { registry } from './metrics.js';

// Register only when an explicit observer is constructed.
let counters: PassiveSink | undefined;
export function passiveHealthMetrics(): PassiveSink {
  if (counters) return counters;
  const observations = new Counter({
    name: 'ai_coworker_provider_health_observations_total',
    help: 'Owned attributable observations completed on this worker.',
    labelNames: ['provider', 'kind'],
    registers: [registry],
  });
  const drops = new Counter({
    name: 'ai_coworker_provider_health_discarded_total',
    help: 'Passive observations unavailable or discarded on this worker.',
    labelNames: ['reason'],
    registers: [registry],
  });
  counters = {
    observed(provider, kind) {
      if (
        ['qwen', 'openai', 'openai-compatible', 'deepseek'].includes(provider) &&
        ['success', 'service_failure', 'configuration', 'local'].includes(kind)
      )
        observations.inc({ provider, kind });
    },
    discarded(reason) {
      if (
        [
          'binding',
          'capacity',
          'expired',
          'clock',
          'unknown',
          'control',
          'ownership',
          'telemetry',
        ].includes(reason)
      )
        drops.inc({ reason });
    },
  };
  return counters;
}
export function createWorkerPassiveRecorder() {
  return new PassiveProviderRecorder(passiveHealthMetrics());
}
