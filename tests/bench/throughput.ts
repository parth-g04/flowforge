/**
 * Throughput benchmark (`pnpm bench`): for each worker count in WORKER_COUNTS (default 1,2,4,8),
 * run INSTANCES (default 1000) instances of the 6-step chaos workflow on a fresh database with no
 * failures and no kills; measure wall time from "workers started" to "all COMPLETED".
 * Reports instances/s and committed steps/s. Results -> tests/bench/out/*.json
 * HRMS_LATENCY_MS (default 0) simulates slow external APIs (I/O-bound handlers).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { createFakeHrms } from '@flowforge/fake-hrms';
import { withTenantTx } from '@flowforge/engine';
import { loadEnvFile } from '../../scripts/env.ts';
import { ROOT, createRunDatabase, launchInstances, spawnWorker, waitForTerminal } from '../chaos/lib.ts';

loadEnvFile(`${ROOT}.env`);
const INSTANCES = Number(process.env.INSTANCES ?? 1000);
const COUNTS = (process.env.WORKER_COUNTS ?? '1,2,4,8').split(',').map(Number);
const LATENCY = Number(process.env.HRMS_LATENCY_MS ?? 0);
const rows: {
  workers: number;
  seconds: number;
  instances_per_s: number;
  steps_per_s: number;
  p50_instance_ms: number;
  p95_instance_ms: number;
}[] = [];

for (const n of COUNTS) {
  const hrms = createFakeHrms({ latencyMs: LATENCY });
  const hrmsUrl = await hrms.listen(0, '127.0.0.1');
  const env = await createRunDatabase('ff_bench');
  const ids = await launchInstances(env, INSTANCES); // queue is pre-filled: measures pure drain throughput
  const t0 = Date.now();
  const workers = Array.from({ length: n }, (_, i) =>
    spawnWorker(`bench-${n}-${i + 1}`, env, hrmsUrl, { FF_LEASE_SECONDS: '30', FF_HEARTBEAT_SECONDS: '10' }),
  );
  const ok = await waitForTerminal(env, ids, 1_800_000);
  const seconds = (Date.now() - t0) / 1000;
  const stats = await withTenantTx(env.app, env.tenantId, async (tx) => ({
    steps: (await tx.one<{ n: number }>(`SELECT count(*)::int AS n FROM step_executions WHERE status = 'SUCCEEDED'`)).n,
    lat: await tx.one<{ p50: number; p95: number }>(
      `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM ended_at - started_at) * 1000) AS p50,
              percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM ended_at - started_at) * 1000) AS p95
         FROM workflow_instances WHERE status = 'COMPLETED'`,
    ),
  }));
  workers.forEach((w) => w.proc.kill('SIGTERM'));
  await Promise.all(workers.map((w) => w.exited));
  await hrms.close();
  await env.close();
  if (!ok) throw new Error(`benchmark with ${n} workers did not finish`);
  const row = {
    workers: n,
    seconds: Number(seconds.toFixed(2)),
    instances_per_s: Number((INSTANCES / seconds).toFixed(1)),
    steps_per_s: Number((stats.steps / seconds).toFixed(1)),
    p50_instance_ms: Math.round(stats.lat.p50),
    p95_instance_ms: Math.round(stats.lat.p95),
  };
  rows.push(row);
  console.log(JSON.stringify(row));
}

const out = {
  date: new Date().toISOString(),
  hrms_latency_ms: LATENCY,
  machine: `${cpus().length} vCPU (${cpus()[0]?.model ?? '?'}), node ${process.version}`,
  instances: INSTANCES,
  rows,
};
mkdirSync(`${ROOT}tests/bench/out`, { recursive: true });
writeFileSync(`${ROOT}tests/bench/out/throughput-${Date.now()}.json`, JSON.stringify(out, null, 2));
console.log(
  '\n| workers | wall time (s) | instances/s | steps/s | p50 instance (ms) | p95 instance (ms) |\n|---|---|---|---|---|---|',
);
for (const r of rows)
  console.log(
    `| ${r.workers} | ${r.seconds} | ${r.instances_per_s} | ${r.steps_per_s} | ${r.p50_instance_ms} | ${r.p95_instance_ms} |`,
  );
