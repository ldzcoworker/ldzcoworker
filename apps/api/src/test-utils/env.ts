// =============================================================================
// Integration test environment — loaded BEFORE any module import
// =============================================================================
// The config package validates the whole environment at import time, so these
// must be set before services/database modules load.

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'silent';

process.env.MONGODB_URI = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
process.env.MONGODB_DB_NAME = process.env.MONGODB_DB_NAME ?? 'ai_coworker_integration';

// Redis is not required by these suites; a URL must exist for validation.
process.env.REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

process.env.S3_BUCKET = process.env.S3_BUCKET ?? 'integration-bucket';
process.env.S3_ACCESS_KEY_ID = process.env.S3_ACCESS_KEY_ID ?? 'integration-access-key';
process.env.S3_SECRET_ACCESS_KEY = process.env.S3_SECRET_ACCESS_KEY ?? 'integration-secret-key';
process.env.S3_REGION = process.env.S3_REGION ?? 'us-east-1';

process.env.AUTH_ACCESS_TOKEN_SECRET =
  process.env.AUTH_ACCESS_TOKEN_SECRET ?? 'integration-access-secret-0123456789abcdef';
process.env.AUTH_REFRESH_TOKEN_SECRET =
  process.env.AUTH_REFRESH_TOKEN_SECRET ?? 'integration-refresh-secret-0123456789abcdef';
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY ?? 'integration-encryption-key-0123456789';

// Browser-facing auth endpoints enforce Origin; tests use the dev default.
process.env.PUBLIC_APP_URL = process.env.PUBLIC_APP_URL ?? 'http://localhost:5173';
process.env.RATE_LIMIT_DISABLED = process.env.RATE_LIMIT_DISABLED ?? 'true';

process.env.AUDIT_WRITE_TIMEOUT_MS = process.env.AUDIT_WRITE_TIMEOUT_MS ?? '100';

// P29-1b edge-hardening test tuning (loaded before config is validated).
process.env.WS_AUTH_TIMEOUT_MS = process.env.WS_AUTH_TIMEOUT_MS ?? '500';
process.env.WS_MAX_CONNECTIONS_PER_USER = process.env.WS_MAX_CONNECTIONS_PER_USER ?? '2';
process.env.WS_MAX_CONNECTIONS_PER_IP = process.env.WS_MAX_CONNECTIONS_PER_IP ?? '50';
process.env.WS_MESSAGE_RATE_LIMIT = process.env.WS_MESSAGE_RATE_LIMIT ?? '5';
process.env.WS_MESSAGE_RATE_WINDOW_MS = process.env.WS_MESSAGE_RATE_WINDOW_MS ?? '1000';
process.env.WS_SESSION_REVALIDATE_MS = process.env.WS_SESSION_REVALIDATE_MS ?? '3600000';
process.env.WS_AUTH_MODE = process.env.WS_AUTH_MODE ?? 'both';

process.env.WS_SECURITY_CHANNEL_ENABLED = process.env.WS_SECURITY_CHANNEL_ENABLED ?? 'false';
