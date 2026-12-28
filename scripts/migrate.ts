/**
 * `pnpm migrate`: apply db/migrations and create the least-privilege login roles used by the
 * services (ff_app for the API, ff_worker for workers) from passwords in the environment.
 */
import { fileURLToPath } from 'node:url';
import { ensureLoginRole, migrate } from '@flowforge/engine';
import { loadEnvFile } from './env.ts';

loadEnvFile();
const url = process.env.DATABASE_URL ?? 'postgres://flowforge:flowforge@localhost:5432/flowforge';
const dir = fileURLToPath(new URL('../db/migrations', import.meta.url));

const applied = await migrate(url, dir, (m) => console.log(m));
console.log(applied.length ? `applied ${applied.length} migration(s)` : 'database already up to date');

const appPw = process.env.FF_APP_DB_PASSWORD;
const workerPw = process.env.FF_WORKER_DB_PASSWORD;
if (appPw) {
  await ensureLoginRole(url, 'ff_app', appPw, ['app_user']);
  console.log('login role ff_app ready (member of app_user)');
}
if (workerPw) {
  await ensureLoginRole(url, 'ff_worker', workerPw, ['app_user', 'queue_role']);
  console.log('login role ff_worker ready (member of app_user, queue_role)');
}
