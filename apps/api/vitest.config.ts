import { defineConfig } from 'vitest/config';
import path from 'node:path';

/**
 * Unit test configuration.
 * Integration suites (`*.integration.test.ts`) are excluded here and run via
 * `pnpm test:integration` against a real MongoDB.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Same validated environment as integration; unit tests never connect.
    setupFiles: ['src/test-utils/env.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/*.integration.test.ts'],
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
});
