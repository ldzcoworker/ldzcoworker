// Shared E2E constants — imported by both the Playwright config and the
// global setup so the API and worker use the SAME database per run.

export const E2E_DB_NAME = `ai_coworker_e2e_${Date.now()}`;
export const API_URL = 'http://127.0.0.1:3000';
export const WEB_URL = 'http://127.0.0.1:5173';
export const FAKE_LLM_URL = 'http://127.0.0.1:4010';
export const FAKE_LLM_BASE = `${FAKE_LLM_URL}/v1`;

export const BACKEND_ENV: Record<string, string> = {
  NODE_ENV: 'production',
  LOG_LEVEL: 'warn',
  PORT: '3000',
  PUBLIC_APP_URL: WEB_URL,
  MONGODB_URI: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017',
  MONGODB_DB_NAME: E2E_DB_NAME,
  REDIS_URL: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
  S3_BUCKET: 'e2e-bucket',
  S3_ACCESS_KEY_ID: 'e2e-access',
  S3_SECRET_ACCESS_KEY: 'e2e-secret',
  S3_REGION: 'us-east-1',
  AUTH_ACCESS_TOKEN_SECRET: 'e2e-access-secret-0123456789abcdefghij',
  AUTH_REFRESH_TOKEN_SECRET: 'e2e-refresh-secret-0123456789abcdefghij',
  ENCRYPTION_KEY: 'e2e-encryption-key-0123456789abcdefghij',
  WORKER_CONCURRENCY: '2',
  // Automated tests register many users from one IP.
  RATE_LIMIT_DISABLED: 'true',
  WS_ALLOWED_ORIGINS: 'http://127.0.0.1:3000',
  // Filesystem tools run in the Docker sandbox when requested (fails closed).
  TOOL_SANDBOX_MODE: process.env.TOOL_SANDBOX_MODE === 'docker' ? 'docker' : 'local',
  TOOL_SANDBOX_IMAGE: process.env.TOOL_SANDBOX_IMAGE ?? 'alpine:3.20',
};
