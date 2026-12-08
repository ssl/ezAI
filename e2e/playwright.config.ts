import { join } from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import { E2E_URL, e2eEnv } from './env.ts';

const root = join(import.meta.dirname, '..');

export default defineConfig({
  testDir: '.',
  outputDir: join(root, 'test-results'),
  testMatch: '**/*.spec.ts',
  timeout: 30_000,
  expect: { timeout: 8_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // a test.only left in must not turn CI green on one test
  forbidOnly: !!process.env.CI,
  reporter: [['list']],
  use: { baseURL: E2E_URL, trace: 'retain-on-failure', locale: 'en-US' },
  globalTeardown: './teardown.ts',
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'node e2e/start-daemon.ts',
    cwd: root,
    url: `${E2E_URL}/`,
    reuseExistingServer: false,
    timeout: 30_000,
    // SIGTERM lets the daemon close its database before the run's folder goes
    gracefulShutdown: { signal: 'SIGTERM', timeout: 5_000 },
    env: { EZAI_SECRETS: 'file', SHELL: '/bin/bash', ...e2eEnv() },
  },
});
