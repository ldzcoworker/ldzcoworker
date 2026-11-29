// =============================================================================
// Distributed Rate Limiter — Atomic Redis Lua (P29-1b)
// =============================================================================
// One Lua script performs INCR + PEXPIRE (only on creation) atomically, so
// concurrent API instances share a single window without lost updates.
//
// Failure policy is explicit per policy: fail-closed (503 LIMITER_UNAVAILABLE)
// for security/consequential operations, fail-open + warning for documented
// read-only limits.

import crypto from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import { getEnvConfig } from '@ai-coworker/config';
import { getRedisClient } from './redis.js';
import { AppError } from '../middleware/error-handler.js';
import { createLogger } from './logger.js';
import { rateLimitRejections, rateLimiterUnavailable } from '../observability/metrics.js';

const logger = createLogger('rate-limit');

const ATOMIC_WINDOW_LUA = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
return {count, ttl}
`;

export type RateLimitPolicyName =
  | 'auth-login'
  | 'auth-register'
  | 'auth-refresh'
  | 'security'
  | 'task-mutation'
  | 'approval-decision'
  | 'ws-upgrade'
  | 'api-read';

export interface RateLimitPolicy {
  name: RateLimitPolicyName;
  max: number;
  windowMs: number;
  failClosed: boolean;
}

export interface RateLimitConsumeResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  /** Redis was unavailable; `allowed` already reflects the policy decision. */
  unavailable: boolean;
}

interface MinimalRedis {
  eval(script: string, numberOfKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

/** Hashed identity keeps PII (IP/email) out of Redis keys. */
export function hashRateLimitIdentity(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 32);
}

export function buildRateLimitKey(
  policy: Pick<RateLimitPolicy, 'name'>,
  identity: string
): string {
  return `ac:rl:v1:${policy.name}:${hashRateLimitIdentity(identity)}`;
}

export function getRateLimitPolicies(): Record<RateLimitPolicyName, RateLimitPolicy> {
  const config = getEnvConfig();
  return {
    'auth-login': {
      name: 'auth-login',
      max: config.AUTH_RATE_LIMIT_MAX_REQUESTS,
      windowMs: 15 * 60_000,
      failClosed: true,
    },
    'auth-register': {
      name: 'auth-register',
      max: config.AUTH_REGISTER_RATE_LIMIT_MAX_REQUESTS,
      windowMs: 60 * 60_000,
      failClosed: true,
    },
    'auth-refresh': {
      name: 'auth-refresh',
      max: config.REFRESH_RATE_LIMIT_MAX_REQUESTS,
      windowMs: 60_000,
      failClosed: true,
    },
    security: {
      name: 'security',
      max: config.SECURITY_RATE_LIMIT_MAX_REQUESTS,
      windowMs: 15 * 60_000,
      failClosed: true,
    },
    'task-mutation': {
      name: 'task-mutation',
      max: config.TASK_MUTATION_RATE_LIMIT_MAX_REQUESTS,
      windowMs: 60_000,
      failClosed: true,
    },
    'approval-decision': {
      name: 'approval-decision',
      max: config.APPROVAL_DECISION_RATE_LIMIT_MAX_REQUESTS,
      windowMs: 60_000,
      failClosed: true,
    },
    'ws-upgrade': {
      name: 'ws-upgrade',
      max: config.WS_UPGRADE_RATE_LIMIT_MAX_REQUESTS,
      windowMs: 60_000,
      failClosed: true,
    },
    'api-read': {
      name: 'api-read',
      max: config.API_RATE_LIMIT_MAX_REQUESTS,
      windowMs: config.API_RATE_LIMIT_WINDOW_MS,
      failClosed: false,
    },
  };
}

/**
 * Consume one unit for `identity` under `policy`.
 * Atomic; returns the effective decision including the failure policy.
 */
export async function consumeRateLimit(
  policy: RateLimitPolicy,
  identity: string,
  options: { client?: MinimalRedis; ignoreEnabledFlag?: boolean } = {}
): Promise<RateLimitConsumeResult> {
  const env = getEnvConfig();
  if (!options.ignoreEnabledFlag && (!env.API_RATE_LIMIT_ENABLED || env.RATE_LIMIT_DISABLED)) {
    return {
      allowed: true,
      limit: policy.max,
      remaining: policy.max,
      retryAfterSeconds: 0,
      unavailable: false,
    };
  }

  const client = options.client ?? (getRedisClient() as unknown as MinimalRedis);
  const key = buildRateLimitKey(policy, identity);

  try {
    const raw = (await client.eval(
      ATOMIC_WINDOW_LUA,
      1,
      key,
      policy.windowMs
    )) as [number, number] | number[];

    const count = Number(raw[0] ?? 0);
    const ttlMs = Number(raw[1] ?? policy.windowMs);
    const retryAfterSeconds = Math.max(1, Math.ceil(ttlMs / 1000));

    return {
      allowed: count <= policy.max,
      limit: policy.max,
      remaining: Math.max(0, policy.max - count),
      retryAfterSeconds,
      unavailable: false,
    };
  } catch (error) {
    logger.warn(
      { policy: policy.name, failClosed: policy.failClosed, err: (error as Error).message },
      'Rate limiter unavailable'
    );
    return {
      allowed: !policy.failClosed,
      limit: policy.max,
      remaining: 0,
      retryAfterSeconds: 1,
      unavailable: true,
    };
  }
}

function identityFromRequest(req: Request): string {
  if (req.user?.id) {
    return req.user.orgId ? `user:${req.user.id}:org:${req.user.orgId}` : `user:${req.user.id}`;
  }
  return `ip:${req.ip ?? 'unknown'}`;
}

/**
 * Build a limiter middleware for an explicit policy (tests/ops reuse).
 * A Redis client can be injected to exercise failure policies.
 */
export function createRateLimitMiddleware(
  policy: RateLimitPolicy,
  options: {
    identity?: (req: Request) => string;
    client?: MinimalRedis;
    ignoreEnabledFlag?: boolean;
  } = {}
): RequestHandler {
  return (req, res, next) => {
    const identity = options.identity ? options.identity(req) : identityFromRequest(req);

    void consumeRateLimit(policy, identity, {
      ...(options.client ? { client: options.client } : {}),
      ...(options.ignoreEnabledFlag ? { ignoreEnabledFlag: true } : {}),
    })
      .then((result) => {
        res.setHeader('X-RateLimit-Limit', String(result.limit));
        res.setHeader('X-RateLimit-Remaining', String(result.remaining));

        if (result.unavailable) {
          rateLimiterUnavailable.inc({ policy: policy.name });
        }

        if (result.unavailable && policy.failClosed) {
          next(
            new AppError(
              'LIMITER_UNAVAILABLE',
              'Security rate limiting is temporarily unavailable. Try again shortly.',
              503
            )
          );
          return;
        }

        if (!result.allowed) {
          rateLimitRejections.inc({ policy: policy.name });
          res.setHeader('Retry-After', String(result.retryAfterSeconds));
          next(
            new AppError(
              'RATE_LIMITED',
              'Too many requests. Please try again later.',
              429
            )
          );
          return;
        }

        next();
      })
      .catch(next);
  };
}

/** Express middleware for one policy. */
export function rateLimit(
  policyName: RateLimitPolicyName,
  options: { identity?: (req: Request) => string } = {}
): RequestHandler {
  return (req, res, next) => {
    const policy = getRateLimitPolicies()[policyName];
    createRateLimitMiddleware(policy, options)(req, res, next);
  };
}

/** Read-only global limiter: documented fail-open when Redis is unavailable. */
export const apiReadRateLimit: RequestHandler = rateLimit('api-read');
export const authLoginRateLimit: RequestHandler = rateLimit('auth-login', {
  identity: (req) => `login:${(req.body?.email as string | undefined)?.toLowerCase() ?? ''}:${req.ip ?? ''}`,
});
export const authRegisterRateLimit: RequestHandler = rateLimit('auth-register');
export const refreshRateLimit: RequestHandler = rateLimit('auth-refresh');
export const securityRateLimit: RequestHandler = rateLimit('security');
export const taskMutationRateLimit: RequestHandler = rateLimit('task-mutation');
export const approvalDecisionRateLimit: RequestHandler = rateLimit('approval-decision');

/** Used by the WebSocket upgrade handler (no Express request available). */
export async function consumeWsUpgradeLimit(ip: string): Promise<RateLimitConsumeResult> {
  return consumeRateLimit(getRateLimitPolicies()['ws-upgrade'], `ip:${ip}`);
}
