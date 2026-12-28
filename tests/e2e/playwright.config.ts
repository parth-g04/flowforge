import { defineConfig, devices } from '@playwright/test';

/**
 * E2E against the real stack. `pnpm test:e2e` starts fake-hrms, api, worker and the Vite dev server
 * (or reuses ones already running from `pnpm dev`). Prerequisites: `pnpm run up && pnpm migrate && pnpm seed`.
 */
export default defineConfig({
  testDir: '.',
  timeout: 90_000,
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never', outputFolder: '../../playwright-report' }]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:5173',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    ...devices['Desktop Chrome'],
  },
  webServer: [
    {
      command: 'pnpm --filter @flowforge/fake-hrms start',
      url: 'http://localhost:4000/health',
      reuseExistingServer: true,
      cwd: '../..',
    },
    {
      command: 'pnpm --filter @flowforge/api start',
      url: 'http://localhost:3000/health',
      reuseExistingServer: true,
      cwd: '../..',
    },
    {
      command: 'pnpm --filter @flowforge/worker start',
      url: 'http://localhost:9464/health',
      reuseExistingServer: true,
      cwd: '../..',
    },
    {
      command: 'pnpm --filter @flowforge/web dev',
      url: 'http://localhost:5173',
      reuseExistingServer: true,
      cwd: '../..',
    },
  ],
});
