// =============================================================================
// API Prometheus Metrics (P29-2)
// =============================================================================
// Low-cardinality labels only. Route labels are templates (never raw URLs,
// IDs or query strings). Metric failures are swallowed: observability must
// never change request or execution semantics.

import {
  Registry,
  Counter,
  Histogram,
  Gauge,
  collectDefaultMetrics,
} from 'prom-client';
import type { Request, Response } from 'express';
import { ApprovalModel } from '@ai-coworker/database';

export const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: 'ai_coworker_' });

function safe(fn: () => void): void {
  try {
    fn();
  } catch {
    /* metrics must never break the caller */
  }
}

export const httpRequests: Counter<'method' | 'route' | 'status'> = new Counter({
  name: 'ai_coworker_http_requests_total',
  help: 'HTTP requests by method, route template and status',
  labelNames: ['method', 'route', 'status'],
  registers: [registry],
});

export const httpDuration: Histogram<'method' | 'route' | 'status'> = new Histogram({
  name: 'ai_coworker_http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
});

export const httpErrors: Counter<'method' | 'route' | 'status'> = new Counter({
  name: 'ai_coworker_http_errors_total',
  help: 'HTTP responses with status >= 400',
  labelNames: ['method', 'route', 'status'],
  registers: [registry],
});

export const rateLimitRejections: Counter<'policy'> = new Counter({
  name: 'ai_coworker_rate_limit_rejections_total',
  help: 'Requests rejected by the distributed limiter',
  labelNames: ['policy'],
  registers: [registry],
});

export const rateLimiterUnavailable: Counter<'policy'> = new Counter({
  name: 'ai_coworker_rate_limiter_unavailable_total',
  help: 'Limiter decisions made without Redis (failure policy applied)',
  labelNames: ['policy'],
  registers: [registry],
});

export const wsConnectionsActive = new Gauge({
  name: 'ai_coworker_ws_connections_active',
  help: 'Currently registered WebSocket connections on this instance',
  registers: [registry],
});

export const wsUpgradeFailures: Counter<'reason'> = new Counter({
  name: 'ai_coworker_ws_upgrade_failures_total',
  help: 'Rejected WebSocket upgrades by reason',
  labelNames: ['reason'],
  registers: [registry],
});

export const wsDisconnects: Counter<'reason'> = new Counter({
  name: 'ai_coworker_ws_disconnects_total',
  help: 'WebSocket disconnects by reason',
  labelNames: ['reason'],
  registers: [registry],
});

export const wsMessages: Counter<'type'> = new Counter({
  name: 'ai_coworker_ws_messages_total',
  help: 'Inbound WebSocket messages by bounded type',
  labelNames: ['type'],
  registers: [registry],
});

export const approvalDecisions: Counter<'decision'> = new Counter({
  name: 'ai_coworker_approval_decisions_total',
  help: 'Approval decisions by outcome',
  labelNames: ['decision'],
  registers: [registry],
});

export const recoveryAttempts: Counter<'sweep'> = new Counter({
  name: 'ai_coworker_recovery_attempts_total',
  help: 'Recovery cycle/sweep attempts',
  labelNames: ['sweep'],
  registers: [registry],
});

export const recoveryFailures: Counter<'sweep'> = new Counter({
  name: 'ai_coworker_recovery_failures_total',
  help: 'Recovery cycle/sweep failures',
  labelNames: ['sweep'],
  registers: [registry],
});

export const reclaimedTasks: Counter = new Counter({
  name: 'ai_coworker_recovery_reclaimed_tasks_total',
  help: 'Tasks reclaimed by recovery',
  registers: [registry],
});

export const uncertainReceiptsMarked: Counter = new Counter({
  name: 'ai_coworker_uncertain_receipts_total',
  help: 'Tool receipts marked uncertain for reconciliation',
  registers: [registry],
});

const pendingCache = { at: 0, value: 0 };
const PENDING_TTL_MS = 10_000;

export const pendingApprovals = new Gauge({
  name: 'ai_coworker_pending_approvals',
  help: 'Approvals awaiting a decision (cached, DB-backed)',
  registers: [registry],
  async collect() {
    const now = Date.now();
    if (now - pendingCache.at < PENDING_TTL_MS) {
      this.set(pendingCache.value);
      return;
    }
    try {
      pendingCache.value = await ApprovalModel.countDocuments({ status: 'pending' });
      pendingCache.at = now;
      this.set(pendingCache.value);
    } catch {
      // Keep the previous value; never fail a scrape with a DB outage.
    }
  },
});

export const auditWriteFailures: Counter = new Counter({
  name: 'ai_coworker_audit_write_failures_total',
  help: 'Audit writes that timed out or failed',
  registers: [registry],
});

/** Route template for bounded labels. */
export function routeTemplate(req: Request): string {
  const route = req.route as { path?: string } | undefined;
  const base = req.baseUrl ?? '';
  const path = route?.path ?? 'unmatched';
  return `${base}${path}`.replace(/\/{2,}/g, '/').slice(0, 120);
}

export function metricsMiddleware(req: Request, res: Response, next: () => void): void {
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    safe(() => {
      const labels = {
        method: req.method,
        route: routeTemplate(req),
        status: String(res.statusCode),
      };
      httpRequests.inc(labels);
      httpDuration.observe(
        labels,
        Number(process.hrtime.bigint() - started) / 1_000_000_000
      );
      if (res.statusCode >= 400) httpErrors.inc(labels);
    });
  });
  next();
}

/** Prometheus text exposition. */
export async function renderMetrics(): Promise<string> {
  return registry.metrics();
}

export function metricsContentType(): string {
  return registry.contentType;
}

/** Recovery decisions and convergence (P29-3g.5, bounded labels only). */
export const recoveryDecisions: Counter<'decision'> = new Counter({
  name: 'ai_coworker_recovery_decisions_total',
  help: 'Recovery decisions by classification',
  labelNames: ['decision'],
  registers: [registry],
});

export const recoveryConvergence: Histogram<'outcome'> = new Histogram({
  name: 'ai_coworker_recovery_convergence_seconds',
  help: 'Time from a task failing to being re-queued by recovery',
  labelNames: ['outcome'],
  buckets: [1, 5, 15, 30, 60, 120, 300, 900],
  registers: [registry],
});

export const expiredLeaseReconciliations: Counter = new Counter({
  name: 'ai_coworker_expired_budget_lease_reconciliations_total',
  help: 'Expired budget leases reconciled conservatively',
  registers: [registry],
});

export const orphanCheckpointsPruned: Counter = new Counter({
  name: 'ai_coworker_orphan_checkpoints_pruned_total',
  help: 'Orphan checkpoint candidates removed by conservative cleanup',
  registers: [registry],
});
/** Agent version lifecycle events (P29-4.2). Bounded labels only. */
export const agentVersionEvents: Counter<'event'> = new Counter({
  name: 'ai_coworker_agent_version_events_total',
  help: 'Agent configuration revision lifecycle events',
  labelNames: ['event'],
  registers: [registry],
});