import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenantTx, type StepHandler } from '@flowforge/engine';
import { createHarness, linearDefinition, type Harness } from './harness.ts';

/**
 * Phase 3 acceptance: 200 instances, 4 concurrent workers (real clock, real SKIP LOCKED):
 * every instance completes and no task is ever executed by two workers at the same time.
 */
let h: Harness;
const running = new Map<string, string>();
const overlaps: string[] = [];
let executions = 0;

function instrument(handlers: Record<string, StepHandler>): void {
  for (const [type, handler] of Object.entries(handlers)) {
    handlers[type] = async (ctx) => {
      const key = ctx.idempotencyKey;
      if (running.has(key)) overlaps.push(key);
      running.set(key, ctx.stepId);
      executions++;
      try {
        await new Promise((r) => setTimeout(r, Math.random() * 3));
        return await handler(ctx);
      } finally {
        running.delete(key);
      }
    };
  }
}

beforeAll(async () => {
  h = await createHarness({ realClock: true });
  await h.publish(linearDefinition());
  instrument(h.handlers);
});
afterAll(() => h.close());

async function waitFor(cond: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timed out');
}

describe('concurrent workers', () => {
  it('200 instances x 4 workers: all complete, no overlapping executions', async () => {
    const N = 200;
    const ids: string[] = [];
    for (let i = 0; i < N; i++)
      ids.push(await h.start('linear', { employee_id: `e${i}@acme.test`, days: 3 + (i % 5) }));
    const workers = [1, 2, 3, 4].map((n) => h.worker(`w${n}`, { concurrency: 8, batchSize: 5, pollMs: 5 }));
    workers.forEach((w) => w.start());

    await waitFor(async () => {
      const r = await withTenantTx(h.db.app, h.tenant.id, (tx) =>
        tx.one<{ n: number }>(
          `SELECT count(*)::int AS n FROM workflow_instances WHERE id = ANY($1) AND status = 'COMPLETED'`,
          [ids],
        ),
      );
      return r.n === N;
    }, 90_000);
    await Promise.all(workers.map((w) => w.stop()));

    expect(overlaps).toEqual([]);
    // exactly one successful execution per (instance, step) and per task
    const dup = await withTenantTx(h.db.app, h.tenant.id, (tx) =>
      tx.query(
        `SELECT instance_id, step_id, count(*) FROM step_executions WHERE instance_id = ANY($1) AND status = 'SUCCEEDED'
                GROUP BY 1, 2 HAVING count(*) > 1`,
        [ids],
      ),
    );
    expect(dup).toEqual([]);
    const perWorker = await withTenantTx(h.db.app, h.tenant.id, (tx) =>
      tx.query<{ worker_id: string; n: number }>(
        `SELECT worker_id, count(*)::int AS n FROM step_executions WHERE instance_id = ANY($1) AND worker_id IS NOT NULL GROUP BY 1`,
        [ids],
      ),
    );
    expect(perWorker.length).toBe(4); // work was actually distributed
    const effects = h.hrms.effects.filter((e) => ids.includes(e.instanceId ?? ''));
    expect(effects.length).toBe(N); // every instance has days >= 3 -> exactly one payment each
    expect(new Set(effects.map((e) => e.key)).size).toBe(N);
    const leftovers = await withTenantTx(h.db.app, h.tenant.id, (tx) =>
      tx.query(`SELECT id FROM tasks WHERE instance_id = ANY($1) AND status <> 'DONE'`, [ids]),
    );
    expect(leftovers).toEqual([]);
    expect(executions).toBeGreaterThanOrEqual(N * 4);
  });
});
