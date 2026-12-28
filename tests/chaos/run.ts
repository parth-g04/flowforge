/**
 * Phase 8 crash test (`pnpm chaos`):
 *   1. fresh database, N worker PROCESSES, fake-hrms with transient failures (FAIL_RATE)
 *   2. launch INSTANCES instances of a 6-step workflow (4 external http effects each)
 *   3. every 2–5 s: `kill -9` a random worker and start a replacement
 *   4. wait for all instances to finish, then verify:
 *      - every instance COMPLETED
 *      - every side effect happened EXACTLY once in the fake-hrms ledger (by idempotency key)
 *      - no orphan RUNNING tasks, no duplicate successful step executions
 * Env: INSTANCES (1000) WORKERS (4) KILL_MIN_MS (2000) KILL_MAX_MS (5000) FAIL_RATE (0.05)
 *      HRMS_LATENCY_MS (150, simulated external API latency) TIMEOUT_S (900)
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { createFakeHrms } from '@flowforge/fake-hrms';
import { withTenantTx } from '@flowforge/engine';
import { loadEnvFile } from '../../scripts/env.ts';
import {
  HTTP_STEPS,
  ROOT,
  counts,
  createRunDatabase,
  launchInstances,
  spawnWorker,
  waitForTerminal,
  type WorkerProc,
} from './lib.ts';

loadEnvFile(`${ROOT}.env`);
const INSTANCES = Number(process.env.INSTANCES ?? 1000);
const WORKERS = Number(process.env.WORKERS ?? 4);
const KILL_MIN = Number(process.env.KILL_MIN_MS ?? 2000);
const KILL_MAX = Number(process.env.KILL_MAX_MS ?? 5000);
const FAIL_RATE = Number(process.env.FAIL_RATE ?? 0.05);
const TIMEOUT_S = Number(process.env.TIMEOUT_S ?? 900);
const LATENCY = Number(process.env.HRMS_LATENCY_MS ?? 150);
const log = (msg: string): void => console.log(`[chaos ${new Date().toISOString().slice(11, 19)}] ${msg}`);

// deterministic fault injection in fake-hrms
let seed = 1234567;
const rand = (): number => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;

// HRMS_DEDUPE=0 is a negative control: a naive API that ignores idempotency keys -> duplicates appear.
const DEDUPE = process.env.HRMS_DEDUPE !== '0';
const hrms = createFakeHrms({ failRate: FAIL_RATE, random: rand, latencyMs: LATENCY, dedupe: DEDUPE });
const hrmsUrl = await hrms.listen(0, '127.0.0.1');
const env = await createRunDatabase('ff_chaos');
log(
  `database ${env.name}; fake-hrms ${hrmsUrl} (fail rate ${FAIL_RATE}, latency ${LATENCY} ms); ${WORKERS} workers; ${INSTANCES} instances`,
);

let generation = 0;
const workers = new Map<string, WorkerProc>();
const start = (): void => {
  const id = `chaos-w${++generation}`;
  workers.set(id, spawnWorker(id, env, hrmsUrl));
};
for (let i = 0; i < WORKERS; i++) start();

const t0 = Date.now();
const ids = await launchInstances(env, INSTANCES);
log(`launched ${ids.length} instances in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

let kills = 0;
let chaosOn = true;
const chaos = (async () => {
  while (chaosOn) {
    await new Promise((r) => setTimeout(r, KILL_MIN + Math.random() * (KILL_MAX - KILL_MIN)));
    if (!chaosOn) break;
    const victims = [...workers.values()];
    const victim = victims[Math.floor(Math.random() * victims.length)];
    if (!victim) continue;
    victim.proc.kill('SIGKILL');
    await victim.exited;
    workers.delete(victim.id);
    kills++;
    start();
    log(`kill -9 ${victim.id} (#${kills}); started replacement chaos-w${generation}`);
  }
})();

let lastLog = 0;
const finished = await waitForTerminal(env, ids, TIMEOUT_S * 1000, (c) => {
  if (Date.now() - lastLog > 5000) {
    lastLog = Date.now();
    log(`progress ${JSON.stringify(c)}`);
  }
});
const elapsed = (Date.now() - t0) / 1000;
chaosOn = false;
await chaos;
for (const w of workers.values()) w.proc.kill('SIGTERM');
await Promise.all([...workers.values()].map((w) => w.exited));

// ---------------- verification ----------------
const status = await counts(env, ids);
const db = await withTenantTx(env.app, env.tenantId, async (tx) => ({
  running: (await tx.one<{ n: number }>(`SELECT count(*)::int AS n FROM tasks WHERE status = 'RUNNING'`)).n,
  notDone: (await tx.one<{ n: number }>(`SELECT count(*)::int AS n FROM tasks WHERE status <> 'DONE'`)).n,
  dupSuccess: (
    await tx.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM (SELECT instance_id, step_id FROM step_executions WHERE status = 'SUCCEEDED' AND kind = 'EXECUTE' GROUP BY 1, 2 HAVING count(*) > 1) d`,
    )
  ).n,
  retries: (await tx.one<{ n: number }>(`SELECT count(*)::int AS n FROM step_executions WHERE status = 'RETRYING'`)).n,
  executions: (await tx.one<{ n: number }>(`SELECT count(*)::int AS n FROM step_executions WHERE status = 'SUCCEEDED'`))
    .n,
  workersSeen: (
    await tx.one<{ n: number }>(
      `SELECT count(DISTINCT worker_id)::int AS n FROM step_executions WHERE worker_id IS NOT NULL`,
    )
  ).n,
}));
const perStep = new Map<string, number>();
for (const e of hrms.effects) {
  const k = `${e.instanceId}|${e.stepId}`;
  perStep.set(k, (perStep.get(k) ?? 0) + 1);
}
const idSet = new Set(ids);
let missing = 0;
let duplicated = 0;
for (const id of ids)
  for (const step of HTTP_STEPS) {
    const n = perStep.get(`${id}|${step}`) ?? 0;
    if (n === 0) missing++;
    if (n > 1) duplicated++;
  }
const foreign = hrms.effects.filter((e) => !idSet.has(e.instanceId ?? '')).length;

const checks = {
  all_completed: finished && (status.COMPLETED ?? 0) === INSTANCES,
  effects_exactly_once:
    missing === 0 && duplicated === 0 && hrms.effects.length === INSTANCES * HTTP_STEPS.length && foreign === 0,
  no_orphan_running_tasks: db.running === 0 && db.notDone === 0,
  no_duplicate_step_commits: db.dupSuccess === 0,
};
const result = {
  date: new Date().toISOString(),
  machine: `${cpus().length} vCPU, ${process.platform}, node ${process.version}`,
  config: {
    INSTANCES,
    WORKERS,
    KILL_MIN,
    KILL_MAX,
    FAIL_RATE,
    hrms_latency_ms: LATENCY,
    hrms_dedupe: DEDUPE,
    worker_concurrency: Number(process.env.WORKER_CONCURRENCY ?? 10),
    lease_s: Number(process.env.FF_LEASE_SECONDS ?? 5),
  },
  elapsed_s: Number(elapsed.toFixed(1)),
  kills,
  worker_processes_used: generation,
  instance_status: status,
  hrms: {
    requests: hrms.stats.requests,
    effects: hrms.effects.length,
    idempotent_replays: hrms.stats.replays,
    injected_failures: hrms.stats.injectedFailures,
  },
  engine: {
    retries_recorded: db.retries,
    successful_step_executions: db.executions,
    distinct_workers_committing: db.workersSeen,
  },
  effect_check: { expected: INSTANCES * HTTP_STEPS.length, missing, duplicated, foreign },
  checks,
  passed: Object.values(checks).every(Boolean),
};
mkdirSync(`${ROOT}tests/chaos/out`, { recursive: true });
const file = `${ROOT}tests/chaos/out/chaos-${Date.now()}.json`;
writeFileSync(file, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
log(`${result.passed ? 'PASSED' : 'FAILED'} — results written to ${file}`);
await hrms.close();
await env.close();
process.exit(result.passed ? 0 : 1);
