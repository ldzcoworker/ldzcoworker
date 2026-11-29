// =============================================================================
// Worker Observability Server — health, readiness, metrics
// =============================================================================
// Binds to a local/private address by default (WORKER_METRICS_HOST). Scrapers
// must target each worker process independently; BullMQ queue metrics are
// process-level gauges refreshed on a timer.

import http from 'node:http';
import { getEnvConfig } from '@ai-coworker/config';
import { createLogger } from '../lib/logger.js';
import { metricsContentType, renderMetrics } from './metrics.js';

const logger = createLogger('worker-observability');

export interface ReadinessResult {
  ready: boolean;
  details: Record<string, unknown>;
}

export interface ObservabilityServerHandle {
  close: () => Promise<void>;
  port: number;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

export async function startObservabilityServer(
  checkReadiness: () => Promise<ReadinessResult>
): Promise<ObservabilityServerHandle> {
  const config = getEnvConfig();

  if (!config.METRICS_ENABLED) {
    return { close: async () => undefined, port: 0 };
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (url.pathname === '/health/live') {
      sendJson(res, 200, { status: 'ok', timestamp: new Date().toISOString() });
      return;
    }

    if (url.pathname === '/health/ready') {
      void checkReadiness()
        .then((result) => {
          sendJson(res, result.ready ? 200 : 503, {
            status: result.ready ? 'ready' : 'not_ready',
            timestamp: new Date().toISOString(),
            ...result.details,
          });
        })
        .catch(() => {
          sendJson(res, 503, { status: 'not_ready', timestamp: new Date().toISOString() });
        });
      return;
    }

    if (url.pathname === '/metrics') {
      if (config.METRICS_TOKEN) {
        const auth = req.headers.authorization ?? '';
        if (auth !== `Bearer ${config.METRICS_TOKEN}`) {
          sendJson(res, 403, { error: 'forbidden' });
          return;
        }
      }
      void renderMetrics()
        .then((body) => {
          res.writeHead(200, {
            'content-type': metricsContentType(),
            'cache-control': 'no-store',
          });
          res.end(body);
        })
        .catch(() => {
          sendJson(res, 500, { error: 'metrics_unavailable' });
        });
      return;
    }

    sendJson(res, 404, { error: 'not_found' });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.WORKER_METRICS_PORT, config.WORKER_METRICS_HOST, () => resolve());
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  logger.info(
    { host: config.WORKER_METRICS_HOST, port },
    'Worker observability server listening'
  );

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
