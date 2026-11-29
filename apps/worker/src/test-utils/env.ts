// Worker integration test environment. Loaded before any module import so
// @ai-coworker/config validates successfully.

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.MONGODB_URI = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
process.env.MONGODB_DB_NAME = process.env.MONGODB_DB_NAME ?? 'ai_coworker_worker_integration';
process.env.REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
process.env.S3_BUCKET = 'worker-test';
process.env.S3_ACCESS_KEY_ID = 'worker-test';
process.env.S3_SECRET_ACCESS_KEY = 'worker-test';
process.env.S3_REGION = 'us-east-1';
process.env.AUTH_ACCESS_TOKEN_SECRET = 'worker-test-access-secret-0123456789';
process.env.AUTH_REFRESH_TOKEN_SECRET = 'worker-test-refresh-secret-0123456789';
process.env.ENCRYPTION_KEY = 'worker-test-encryption-key-0123456789';
process.env.TOOL_WORKSPACE_ROOT = process.env.TOOL_WORKSPACE_ROOT ?? process.cwd();
