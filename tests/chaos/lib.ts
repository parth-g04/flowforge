import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { validateDefinition } from '@flowforge/dsl';
import {
  Engine,
  createPool,
  ensureLoginRole,
  getPublishedDefinition,
  migrate,
  systemClock,
  withInstanceTx,
  withTenantTx,
  type Pool,
} from '@flowforge/engine';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const CHAOS_DEFINITION = JSON.parse(
  readFileSync(fileURLToPath(new URL('./workflow.json', import.meta.url)), 'utf8'),
) as Record<string, unknown>;
export const HTTP_STEPS = ['create_record', 'order_laptop', 'create_account', 'enroll_payroll'];

export interface Env {
  name: string;
  adminUrl: string;
  workerUrl: string;
  app: Pool;
  tenantId: string;
  close(): Promise<void>;
}

/** A fresh, migrated database for one chaos/benchmark run (dropped afterwards unless KEEP_DB=1). */
export async function createRunDatabase(prefix: string): Promise<Env> {
  const base = process.env.DATABASE_URL;
  if (!base)
    throw new Error(
      'DATABASE_URL (superuser) is required, e.g. postgres://flowforge:flowforge@localhost:5432/flowforge',
    );
  const name = `${prefix}_${Date.now().toString(36)}`;
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const u = new URL(base);
  u.pathname = `/${name}`;
  const adminUrl = u.toString();
  await migrate(adminUrl, `${ROOT}db/migrations`);
  const pw = 'ff_chaos_password';
  await ensureLoginRole(base, 'ff_chaos_worker', pw, ['app_user', 'queue_role']);
  const w = new URL(adminUrl);
  w.username = 'ff_chaos_worker';
  w.password = pw;
  const app = createPool(w.toString(), 10, 'chaos-runner');
  const tenantId = (await app.query<{ id: string }>(`SELECT ff_create_tenant('chaos', 'Chaos Co') AS id`)).rows[0]
    ?.id as string;
  const res = validateDefinition(CHAOS_DEFINITION);
  if (!res.ok) throw new Error('chaos workflow invalid');
  await withTenantTx(app, tenantId, (tx) =>
    tx.exec(
      `INSERT INTO workflow_definitions (tenant_id, key, version, name, status, definition, published_at) VALUES (ff_current_tenant(), $1, 1, $2, 'PUBLISHED', $3, now())`,
      [res.definition.key, res.definition.name, JSON.stringify(res.definition)],
    ),
  );
  return {
    name,
    adminUrl,
    workerUrl: w.toString(),
    app,
    tenantId,
    async close() {
      await app.end();
      if (process.env.KEEP_DB === '1') return;
      const c = new pg.Client({ connectionString: base });
      await c.connect();
      await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await c.end();
    },
  };
}

/** Start `n` instances of the chaos workflow (direct engine calls, batched). */
export async function launchInstances(env: Env, n: number): Promise<string[]> {
  const engine = new Engine({ clock: systemClock });
  const ids: string[] = [];
  const batch = 50;
  for (let i = 0; i < n; i += batch) {
    const chunk = await withInstanceTx(env.app, env.tenantId, async (tx) => {
      const def = await getPublishedDefinition(tx, 'chaos_onboarding');
      const out: string[] = [];
      for (let j = i; j < Math.min(n, i + batch); j++)
        out.push(await engine.startInstance(tx, def, { email: `user${j}@chaos.test`, seq: j }, null));
      return out;
    });
    ids.push(...chunk);
  }
  return ids;
}

/** How to run TypeScript entrypoints: Node >= 22.18 strips types natively, otherwise use tsx. */
function tsRunner(): string[] {
  const features = process.features as { typescript?: string };
  return features.typescript ? [] : ['--import', 'tsx'];
}

export interface WorkerProc {
  id: string;
  proc: ChildProcess;
  exited: Promise<number | null>;
}

export function spawnWorker(
  id: string,
  env: Env,
  hrmsUrl: string,
  extra: Record<string, string> = {},
  port = 0,
): WorkerProc {
  const proc = spawn(process.execPath, [...tsRunner(), `${ROOT}apps/worker/src/main.ts`], {
    cwd: ROOT,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      WORKER_DATABASE_URL: env.workerUrl,
      WORKER_ID: id,
      WORKER_METRICS_PORT: String(port),
      WORKER_CONCURRENCY: process.env.WORKER_CONCURRENCY ?? '10',
      FF_LEASE_SECONDS: process.env.FF_LEASE_SECONDS ?? '5',
      FF_HEARTBEAT_SECONDS: process.env.FF_HEARTBEAT_SECONDS ?? '1.5',
      FF_REAPER_SECONDS: process.env.FF_REAPER_SECONDS ?? '1',
      FF_POLL_MS: process.env.FF_POLL_MS ?? '50',
      FF_DEV_CLOCK: 'false',
      FF_WORKFLOW_ENV: 'HRMS_URL',
      HRMS_URL: hrmsUrl,
      FF_HTTP_ALLOWED_HOSTS: '127.0.0.1,localhost',
      EMAIL_TRANSPORT: 'log',
      LOG_LEVEL: 'error',
      ...extra,
    },
  });
  proc.stderr?.on('data', (d: Buffer) => {
    const s = d.toString();
    if (!/ExperimentalWarning|--trace-warnings/.test(s)) process.stderr.write(`[${id}] ${s}`);
  });
  const exited = new Promise<number | null>((resolve) => proc.on('exit', (code) => resolve(code)));
  return { id, proc, exited };
}

export async function counts(env: Env, ids: string[]): Promise<Record<string, number>> {
  const rows = await withTenantTx(env.app, env.tenantId, (tx) =>
    tx.query<{ status: string; n: number }>(
      'SELECT status, count(*)::int AS n FROM workflow_instances WHERE id = ANY($1) GROUP BY 1',
      [ids],
    ),
  );
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

export async function waitForTerminal(
  env: Env,
  ids: string[],
  timeoutMs: number,
  onProgress?: (c: Record<string, number>) => void,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const c = await counts(env, ids);
    onProgress?.(c);
    if ((c.COMPLETED ?? 0) + (c.FAILED ?? 0) + (c.CANCELLED ?? 0) === ids.length) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}
