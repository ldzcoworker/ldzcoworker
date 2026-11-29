// =============================================================================
// Configuration Management with Environment Validation
// =============================================================================

import { config } from 'dotenv';
import { z } from 'zod';
import { parseEnvBoolean, parseEnvNumber } from '@ai-coworker/shared';

// Load environment variables from .env file
config();

/**
 * Environment configuration schema
 */
const EnvSchema = z.object({
  // Application
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  PUBLIC_APP_URL: z.string().url().optional(),

  // MongoDB
  MONGODB_URI: z.string().min(1),
  MONGODB_DB_NAME: z.string().min(1).default('ai_coworker'),

  // Redis
  REDIS_URL: z.string().min(1),
  REDIS_TLS: z.preprocess((val) => parseEnvBoolean(val as string | undefined, false), z.boolean()),

  // S3
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  S3_FORCE_PATH_STYLE: z.preprocess(
    (val) => parseEnvBoolean(val as string | undefined, false),
    z.boolean()
  ),

  // Authentication
  AUTH_ACCESS_TOKEN_SECRET: z.string().min(32),
  AUTH_REFRESH_TOKEN_SECRET: z.string().min(32),
  ENCRYPTION_KEY: z.string().min(32),
  AUTH_ACCESS_TOKEN_EXPIRES_IN: z.string().default('15m'),
  AUTH_REFRESH_TOKEN_EXPIRES_IN: z.string().default('7d'),
  /** Hard cap on a refresh-session family lifetime, regardless of rotation. */
  AUTH_REFRESH_ABSOLUTE_EXPIRES_IN: z.string().default('30d'),
  /**
   * Grace window in which a losing concurrent refresh (presenting the previous
   * credential) is treated as a legitimate race instead of reuse.
   */
  AUTH_REFRESH_RACE_GRACE_MS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 15000),
    z.number().int().min(1000).max(120000)
  ),
  /** Comma-separated absolute origins allowed to call cookie-auth endpoints. */
  TRUSTED_ORIGINS: z.string().optional(),
  /** Upper bound for a single audit write; never stalls a security action. */
  AUDIT_WRITE_TIMEOUT_MS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 2000),
    z.number().int().min(50).max(30000)
  ),

  // ---------------------------------------------------------------------------
  // P29-1b — Edge hardening
  // ---------------------------------------------------------------------------
  /** Express trust proxy setting: false | true | loopback | linklocal | uniquelocal | number */
  TRUST_PROXY: z.string().default('false'),
  API_RATE_LIMIT_ENABLED: z.preprocess(
    (val) => parseEnvBoolean(val as string | undefined, true),
    z.boolean()
  ),
  API_RATE_LIMIT_WINDOW_MS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 60000),
    z.number().int().min(1000).max(3600000)
  ),
  API_RATE_LIMIT_MAX_REQUESTS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 600),
    z.number().int().min(1).max(1000000)
  ),
  AUTH_RATE_LIMIT_MAX_REQUESTS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 10),
    z.number().int().min(1).max(100000)
  ),
  AUTH_REGISTER_RATE_LIMIT_MAX_REQUESTS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 5),
    z.number().int().min(1).max(100000)
  ),
  REFRESH_RATE_LIMIT_MAX_REQUESTS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 60),
    z.number().int().min(1).max(1000000)
  ),
  SECURITY_RATE_LIMIT_MAX_REQUESTS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 10),
    z.number().int().min(1).max(100000)
  ),
  TASK_MUTATION_RATE_LIMIT_MAX_REQUESTS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 60),
    z.number().int().min(1).max(1000000)
  ),
  APPROVAL_DECISION_RATE_LIMIT_MAX_REQUESTS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 60),
    z.number().int().min(1).max(1000000)
  ),
  WS_UPGRADE_RATE_LIMIT_MAX_REQUESTS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 10),
    z.number().int().min(1).max(100000)
  ),
  /** Comma-separated origins allowed to open WebSockets (PUBLIC_APP_URL always allowed). */
  WS_ALLOWED_ORIGINS: z.string().optional(),
  /** query | message | both (compatibility window). */
  WS_AUTH_MODE: z.enum(['query', 'message', 'both']).default('both'),
  WS_AUTH_TIMEOUT_MS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 5000),
    z.number().int().min(500).max(30000)
  ),
  WS_MAX_PAYLOAD_BYTES: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 65536),
    z.number().int().min(1024).max(1048576)
  ),
  WS_MAX_CONNECTIONS_PER_IP: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 20),
    z.number().int().min(1).max(100000)
  ),
  WS_MAX_CONNECTIONS_PER_USER: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 5),
    z.number().int().min(1).max(10000)
  ),
  WS_MAX_CONNECTIONS_PER_ORG: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 50),
    z.number().int().min(1).max(100000)
  ),
  WS_MAX_PENDING_AUTH: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 200),
    z.number().int().min(1).max(100000)
  ),
  WS_MESSAGE_RATE_LIMIT: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 30),
    z.number().int().min(1).max(100000)
  ),
  WS_MESSAGE_RATE_WINDOW_MS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 10000),
    z.number().int().min(1000).max(600000)
  ),
  WS_HEARTBEAT_INTERVAL_MS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 30000),
    z.number().int().min(5000).max(300000)
  ),
  WS_IDLE_TIMEOUT_MS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 90000),
    z.number().int().min(10000).max(3600000)
  ),
  WS_MAX_BUFFERED_BYTES: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 1048576),
    z.number().int().min(65536).max(67108864)
  ),
  WS_SECURITY_CHANNEL_ENABLED: z.preprocess(
    (val) => parseEnvBoolean(val as string | undefined, true),
    z.boolean()
  ),
  AUDIT_QUERY_MAX_PAGE_SIZE: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 100),
    z.number().int().min(1).max(500)
  ),


  // ---------------------------------------------------------------------------
  // P29-2 — Observability & operations
  // ---------------------------------------------------------------------------
  METRICS_ENABLED: z.preprocess(
    (val) => parseEnvBoolean(val as string | undefined, true),
    z.boolean()
  ),
  /** When set, /metrics requires Authorization: Bearer <token>. */
  METRICS_TOKEN: z.string().min(16).optional(),
  WORKER_METRICS_HOST: z.string().default('127.0.0.1'),
  WORKER_METRICS_PORT: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 9464),
    z.number().int().min(0).max(65535)
  ),
  /** Worker heartbeats older than this are operationally dead. */
  WORKER_HEARTBEAT_STALE_MS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 30000),
    z.number().int().min(5000).max(3600000)
  ),
  OPERATIONS_MAX_TIMELINE_ITEMS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 200),
    z.number().int().min(10).max(1000)
  ),

  /** How often realtime connections revalidate token generation and membership. */
  WS_SESSION_REVALIDATE_MS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 60000),
    z.number().int().min(5000).max(3600000)
  ),

  // LLM Providers
  DEFAULT_LLM_PROVIDER: z.enum(['alibaba', 'deepseek', 'openclaw']).default('deepseek'),
  DEFAULT_LLM_MODEL: z.string().min(1).default('qwen-max'),
  ALIBABA_API_KEY: z.string().optional(),
  ALIBABA_BASE_URL: z.string().url().optional(),
  DEEPSEEK_API_KEY: z.string().optional(),
  DEEPSEEK_BASE_URL: z.string().url().optional(),
  OPENCLAW_BASE_URL: z.string().url().optional(),
  OPENCLAW_API_TOKEN: z.string().optional(),

  // Logging
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),

  // Worker
  WORKER_CONCURRENCY: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 5),
    z.number().int().min(1).max(100)
  ),
  WORKER_LOCK_DURATION_MS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 30000),
    z.number().int().min(1000)
  ),

  /**
   * Background recovery (stuck tasks, expired approvals).
   * The interval is only a trigger — MongoDB state remains authoritative.
   */
  RECOVERY_SWEEP_INTERVAL_MS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 30000),
    z.number().int().min(1000)
  ),
  TASK_QUEUE_TIMEOUT_MS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 120000),
    z.number().int().min(1000)
  ),
  TASK_LEASE_TIMEOUT_MS: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 180000),
    z.number().int().min(1000)
  ),
  RECOVERY_BATCH_SIZE: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 50),
    z.number().int().min(1).max(500)
  ),
  RECOVERY_MAX_REQUEUES: z.preprocess(
    (val) => parseEnvNumber(val as string | undefined, 3),
    z.number().int().min(1).max(20)
  ),

  /**
   * Filesystem tool isolation mode.
   * `docker` runs filesystem tools in a hardened container and FAILS CLOSED
   * when the engine or image is unavailable. `local` is in-process path
   * confinement and is intended for development only.
   */
  TOOL_SANDBOX_MODE: z.enum(['local', 'docker']).default('local'),
  TOOL_SANDBOX_IMAGE: z.string().min(1).default('alpine:3.20'),
  /** Absolute docker CLI path; defaults to `docker` on PATH. */
  TOOL_SANDBOX_DOCKER_PATH: z.string().optional(),

  /**
   * Disable HTTP rate limiting. Intended for automated test environments only;
   * production must leave this false.
   */
  RATE_LIMIT_DISABLED: z.preprocess(
    (val) => parseEnvBoolean(val as string | undefined, false),
    z.boolean()
  ),
});

export type EnvConfig = z.infer<typeof EnvSchema>;

/**
 * Validated environment configuration
 */
let _config: EnvConfig | null = null;

/**
 * Get validated environment configuration
 * Throws if validation fails
 */
export function getEnvConfig(): EnvConfig {
  if (_config) return _config;

  const result = EnvSchema.safeParse(process.env);

  if (!result.success) {
    const errors = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Environment validation failed:\n${errors}`);
  }

  _config = result.data;
  return _config;
}

/**
 * Check if running in production
 */
export function isProduction(): boolean {
  return getEnvConfig().NODE_ENV === 'production';
}

/**
 * Check if running in development
 */
export function isDevelopment(): boolean {
  return getEnvConfig().NODE_ENV === 'development';
}

/**
 * Check if running in test mode
 */
export function isTest(): boolean {
  return getEnvConfig().NODE_ENV === 'test';
}

/**
 * Get MongoDB connection options
 */
export function getMongoConfig() {
  const env = getEnvConfig();
  return {
    uri: env.MONGODB_URI,
    dbName: env.MONGODB_DB_NAME,
  };
}

/**
 * Get Redis connection options
 */
export function getRedisConfig() {
  const env = getEnvConfig();
  return {
    url: env.REDIS_URL,
    tls: env.REDIS_TLS,
  };
}

/**
 * Get S3 configuration
 */
export function getS3Config() {
  const env = getEnvConfig();
  return {
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION,
    bucket: env.S3_BUCKET,
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
  };
}

/**
 * Get authentication configuration
 */
export function getAuthConfig() {
  const env = getEnvConfig();
  return {
    accessTokenSecret: env.AUTH_ACCESS_TOKEN_SECRET,
    refreshTokenSecret: env.AUTH_REFRESH_TOKEN_SECRET,
    encryptionKey: env.ENCRYPTION_KEY,
    accessTokenExpiresIn: env.AUTH_ACCESS_TOKEN_EXPIRES_IN,
    refreshTokenExpiresIn: env.AUTH_REFRESH_TOKEN_EXPIRES_IN,
    refreshAbsoluteExpiresIn: env.AUTH_REFRESH_ABSOLUTE_EXPIRES_IN,
    refreshRaceGraceMs: env.AUTH_REFRESH_RACE_GRACE_MS,
    trustedOrigins: env.TRUSTED_ORIGINS,
  };
}

/**
 * Get LLM provider configuration
 */
export function getLLMConfig() {
  const env = getEnvConfig();
  return {
    defaultProvider: env.DEFAULT_LLM_PROVIDER,
    defaultModel: env.DEFAULT_LLM_MODEL,
    alibaba: {
      apiKey: env.ALIBABA_API_KEY,
      baseUrl: env.ALIBABA_BASE_URL,
    },
    deepseek: {
      apiKey: env.DEEPSEEK_API_KEY,
      baseUrl: env.DEEPSEEK_BASE_URL,
    },
    openclaw: {
      baseUrl: env.OPENCLAW_BASE_URL,
      apiToken: env.OPENCLAW_API_TOKEN,
    },
  };
}

// Re-export for convenience
export { config as loadDotEnv };
