/**
 * Vitest global setup: integration tests need a PostgreSQL 16 superuser URL.
 * - DATABASE_URL set  -> use it (e.g. `pnpm run up` database or CI service container)
 * - otherwise         -> start a throwaway postgres:16 container with Testcontainers
 * Each test file then clones a migrated template database (see db.ts), so files run in parallel
 * without sharing state.
 */
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

let container: StartedPostgreSqlContainer | undefined;

export async function setup(): Promise<void> {
  if (process.env.DATABASE_URL) return;
  const { PostgreSqlContainer } = await import('@testcontainers/postgresql');
  container = await new PostgreSqlContainer('postgres:16-alpine')
    .withUsername('flowforge')
    .withPassword('flowforge')
    .withDatabase('flowforge')
    .start();
  process.env.DATABASE_URL = container.getConnectionUri();
}

export async function teardown(): Promise<void> {
  await container?.stop();
}
