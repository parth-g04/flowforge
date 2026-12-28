import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createPool, ensureLoginRole, migrate, migrationsFingerprint, type Pool } from '@flowforge/engine';

const MIGRATIONS = fileURLToPath(new URL('../../db/migrations', import.meta.url));
const TEST_APP_ROLE = 'ff_test_app';
const TEST_WORKER_ROLE = 'ff_test_worker';
const TEST_PASSWORD = 'ff_test_password';

export interface TestDb {
  name: string;
  /** Superuser URL for this database (setup/inspection only — never used by code under test). */
  adminUrl: string;
  /** Least-privilege API role (app_user). */
  appUrl: string;
  /** Least-privilege worker role (app_user + queue_role). */
  workerUrl: string;
  admin: Pool;
  app: Pool;
  worker: Pool;
  close(): Promise<void>;
}

function withDb(url: string, db: string, user?: string, password?: string): string {
  const u = new URL(url);
  u.pathname = `/${db}`;
  if (user) {
    u.username = user;
    u.password = password ?? '';
  }
  return u.toString();
}

async function adminQuery(url: string, fn: (c: pg.Client) => Promise<void>): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await fn(client);
  } finally {
    await client.end();
  }
}

export function baseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url)
    throw new Error('DATABASE_URL is not set (vitest globalSetup starts a Testcontainer when Docker is available)');
  return url;
}

/** Create an isolated, fully migrated database for one test file. */
export async function createTestDb(): Promise<TestDb> {
  const base = baseUrl();
  const template = `ff_tpl_${migrationsFingerprint(MIGRATIONS)}`;
  const name = `ff_test_${randomBytes(5).toString('hex')}`;
  await adminQuery(base, async (c) => {
    await c.query('SELECT pg_advisory_lock(73001)');
    try {
      const exists = (await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [template])).rowCount;
      if (!exists) {
        await c.query(`CREATE DATABASE ${template}`);
        await migrate(withDb(base, template), MIGRATIONS);
        await ensureLoginRole(base, TEST_APP_ROLE, TEST_PASSWORD, ['app_user']);
        await ensureLoginRole(base, TEST_WORKER_ROLE, TEST_PASSWORD, ['app_user', 'queue_role']);
      }
      await c.query(`CREATE DATABASE ${name} TEMPLATE ${template}`);
    } finally {
      await c.query('SELECT pg_advisory_unlock(73001)');
    }
  });
  const adminUrl = withDb(base, name);
  const appUrl = withDb(base, name, TEST_APP_ROLE, TEST_PASSWORD);
  const workerUrl = withDb(base, name, TEST_WORKER_ROLE, TEST_PASSWORD);
  // Small pools: several test files run in parallel against one server (max_connections = 100).
  const admin = createPool(adminUrl, 2, 'test-admin');
  const app = createPool(appUrl, 6, 'test-app');
  const worker = createPool(workerUrl, 12, 'test-worker');
  return {
    name,
    adminUrl,
    appUrl,
    workerUrl,
    admin,
    app,
    worker,
    async close() {
      await Promise.all([admin.end(), app.end(), worker.end()]);
      await adminQuery(base, async (c) => {
        await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      });
    },
  };
}
