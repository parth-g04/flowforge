import { defineConfig } from 'vitest/config';

// Unit tests run everywhere. Integration tests need PostgreSQL: either DATABASE_URL
// (a superuser URL, e.g. the docker-compose database) or Docker for Testcontainers.
export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts'],
    globalSetup: ['tests/support/global-setup.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    pool: 'forks',
    // each integration file holds ~20 connections; keep the total under max_connections (100)
    poolOptions: { forks: { maxForks: 4, minForks: 1 } },
  },
});
