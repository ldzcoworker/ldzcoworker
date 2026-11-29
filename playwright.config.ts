import { defineConfig, devices } from '@playwright/test';
import path from 'node:path';
import { API_URL, WEB_URL, FAKE_LLM_URL, BACKEND_ENV } from './e2e/env';

export default defineConfig({
  testDir: './e2e/specs',
  timeout: 150_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  globalSetup: './e2e/global-setup.ts',
  globalTeardown: './e2e/global-teardown.ts',

  use: {
    baseURL: WEB_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
    actionTimeout: 20_000,
    navigationTimeout: 30_000,
  },

  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],

  webServer: [
    {
      command: 'node e2e/fixtures/fake-llm-server.mjs',
      port: 4010,
      reuseExistingServer: true,
      timeout: 30_000,
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      command: 'pnpm --filter @ai-coworker/api dev',
      url: `${API_URL}/health/live`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        ...BACKEND_ENV,
        TOOL_WORKSPACE_ROOT: path.resolve('.e2e/workspace'),
      },
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      command: 'pnpm --filter @ai-coworker/web exec vite --host 127.0.0.1 --port 5173',
      url: WEB_URL,
      reuseExistingServer: false,
      timeout: 120_000,
      stdout: 'ignore',
      stderr: 'pipe',
    },
  ],
});

export { FAKE_LLM_URL };
