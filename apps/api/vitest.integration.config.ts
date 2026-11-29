import { defineConfig } from 'vitest/config';
import path from 'node:path';

/**
 * Integration test configuration — requires a live MongoDB.
 * If the database is unreachable, `connectTestDb()` throws and the suite fails.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.integration.test.ts'],
    setupFiles: ['src/test-utils/env.ts'],
    // Files and cases run sequentially: they share one database.
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 30_000,
    hookTimeout: 30_000,
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
});
