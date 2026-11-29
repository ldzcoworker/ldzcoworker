import { defineConfig } from 'vitest/config';
import path from 'node:path';

/**
 * Worker test configuration.
 * Excludes integration suites, which require a live MongoDB and are run from
 * `apps/api` (where the services under test live).
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/*.integration.test.ts'],
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
});
