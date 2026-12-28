import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenantTx } from '@flowforge/engine';
import { createHarness, linearDefinition, type Harness } from './harness.ts';

/** Phase 3 acceptance tests: linear flow, retries, idempotency across crashes, lease takeover. */
let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await h.publish(linearDefinition());
});
afterAll(() => h.close());

describe('engine core', () => {
  it('runs a linear workflow to completion with history', async () => {
    const id = await h.start('linear', { employee_id: 'employee@acme.test', days: 3 });
    expect((await h.instance(id)).status).toBe('RUNNING');
    await h.settle();
    const inst = await h.instance(id);
    expect(inst.status).toBe('COMPLETED');
    expect(inst.vars).toMatchObject({
      amount: 300,
      who: 'employee@acme.test',
      payment: { ok: true, path: '/payments' },
    });
    const ex = await h.executions(id);
    expect(ex.filter((e) => e.status === 'SUCCEEDED').map((e) => e.step_id)).toEqual([
      'prepare',
      'check',
      'call',
      'mail',
      'done',
    ]);
    const effect = h.hrms.effects.find((e) => e.instanceId === id);
    expect(effect).toMatchObject({
      path: '/payments',
      stepId: 'call',
      body: { employee_id: 'employee@acme.test', amount: 300 },
    });
    expect([...h.email.sent.values()].find((m) => m.subject === 'Paid 300')?.to).toBe('employee@acme.test');
  });

  it('takes the false branch of a condition', async () => {
    const id = await h.start('linear', { employee_id: 'employee@acme.test', days: 1 });
    await h.settle();
    const ex = await h.executions(id);
    expect(ex.map((e) => e.step_id)).toEqual(['prepare', 'check', 'done']);
    expect(h.hrms.effects.some((e) => e.instanceId === id)).toBe(false);
  });

  it('retries a 500 with exponential backoff and the SAME idempotency key', async () => {
    h.hrms.faults.push({ path: '/payments', status: 500, times: 2, afterEffect: false });
    const id = await h.start('linear', { employee_id: 'employee@acme.test', days: 5 });
    await h.settle();
    let ex = await h.executions(id);
    expect(ex.filter((e) => e.status === 'RETRYING')).toHaveLength(1);
    expect((await h.instance(id)).status).toBe('RUNNING');

    // first retry is due after 0.5-1s (equal jitter on PT1S); the second after 1-2s
    h.manual?.advance(1_000);
    await h.settle();
    h.manual?.advance(2_000);
    await h.settle();

    ex = await h.executions(id);
    const calls = ex.filter((e) => e.step_id === 'call');
    expect(calls.map((e) => [e.status, e.attempt])).toEqual([
      ['RETRYING', 1],
      ['RETRYING', 2],
      ['SUCCEEDED', 3],
    ]);
    expect(new Set(calls.map((e) => e.idempotency_key)).size).toBe(1);
    expect(h.hrms.effects.filter((e) => e.instanceId === id)).toHaveLength(1);
    expect(h.hrms.effects.find((e) => e.instanceId === id)?.key).toBe(calls[0]?.idempotency_key);
    expect((await h.instance(id)).status).toBe('COMPLETED');
  });

  it('a crash after the side effect but before commit does not repeat the effect', async () => {
    let crashes = 0;
    const crashing = h.worker('crashy', {
      leaseSeconds: 30,
      beforeCommit: async (task) => {
        if (task.step_id === 'call' && crashes === 0) {
          crashes++;
          throw new Error('simulated kill -9 between handler and commit');
        }
      },
    });
    const id = await h.start('linear', { employee_id: 'employee@acme.test', days: 4 });
    for (let i = 0; i < 5; i++) await crashing.runOnce().catch(() => undefined);
    const stuck = await withTenantTx(h.db.app, h.tenant.id, (tx) =>
      tx.one<{ status: string; locked_by: string; attempt: number }>(
        `SELECT status, locked_by, attempt FROM tasks WHERE instance_id = $1 AND step_id = 'call'`,
        [id],
      ),
    );
    expect(stuck).toMatchObject({ status: 'RUNNING', locked_by: 'crashy', attempt: 1 });
    expect(h.hrms.effects.filter((e) => e.instanceId === id)).toHaveLength(1);

    // the lease expires, the reaper makes the task READY again, another worker finishes it
    h.manual?.advance(31_000);
    const reaped = await h.scheduler('reaper').reap();
    expect(reaped).toBeGreaterThanOrEqual(1);
    const replaysBefore = h.hrms.stats.replays;
    await h.settle();
    expect((await h.instance(id)).status).toBe('COMPLETED');
    expect(h.hrms.effects.filter((e) => e.instanceId === id)).toHaveLength(1);
    expect(h.hrms.stats.replays).toBe(replaysBefore + 1);
    const ok = (await h.executions(id)).filter((e) => e.step_id === 'call' && e.status === 'SUCCEEDED');
    expect(ok).toHaveLength(1);
    expect(ok[0]?.attempt).toBe(1);
  });

  it('a worker that lost its lease cannot commit (ownership check)', async () => {
    const id = await h.start('linear', { employee_id: 'employee@acme.test', days: 4 });
    const slow = h.worker('slow', { leaseSeconds: 10 });
    const fast = h.worker('fast', { leaseSeconds: 10 });
    await slow.runOnce(); // prepare
    await slow.runOnce(); // check -> "call" becomes READY
    const claimed = await slow.claim(10);
    expect(claimed.map((t) => t.step_id)).toEqual(['call']);
    // slow worker stalls past its lease; reaper hands the task to the fast worker
    h.manual?.advance(11_000);
    await h.scheduler('reaper2').reap();
    await fast.drain();
    expect((await h.instance(id)).status).toBe('COMPLETED');
    // now the slow worker finally finishes: its commit must be rejected
    const lostBefore = (await h.metrics.leaseLost.get()).values[0]?.value ?? 0;
    await slow.process(claimed[0] as NonNullable<(typeof claimed)[0]>);
    const lostAfter = (await h.metrics.leaseLost.get()).values[0]?.value ?? 0;
    expect(lostAfter).toBe(lostBefore + 1);
    const ok = (await h.executions(id)).filter((e) => e.step_id === 'call' && e.status === 'SUCCEEDED');
    expect(ok).toHaveLength(1);
    expect(ok[0]?.worker_id).toBe('fast');
  });

  it('a permanent 4xx fails the instance without retrying', async () => {
    h.hrms.faults.push({ path: '/payments', status: 400, times: 1, afterEffect: false });
    const id = await h.start('linear', { employee_id: 'employee@acme.test', days: 9 });
    await h.settle();
    const inst = await h.instance(id);
    expect(inst.status).toBe('FAILED');
    expect(inst.error).toMatch(/step call failed: POST \/payments -> HTTP 400/);
    expect((await h.executions(id)).filter((e) => e.step_id === 'call').map((e) => e.status)).toEqual(['FAILED']);
  });

  it('exhausted retries fail the step', async () => {
    h.hrms.faults.push({ path: '/payments', status: 503, times: -1, afterEffect: false });
    const id = await h.start('linear', { employee_id: 'employee@acme.test', days: 8 });
    for (let i = 0; i < 6; i++) {
      await h.settle();
      h.manual?.advance(60_000);
    }
    h.hrms.faults.length = 0;
    const inst = await h.instance(id);
    expect(inst.status).toBe('FAILED');
    expect((await h.executions(id)).filter((e) => e.step_id === 'call').map((e) => e.attempt)).toEqual([1, 2, 3, 4]);
  });

  it('records an event stream for SSE', async () => {
    const id = await h.start('linear', { employee_id: 'employee@acme.test', days: 1 });
    await h.settle();
    const events = await withTenantTx(h.db.app, h.tenant.id, (tx) =>
      tx.query<{ type: string }>('SELECT type FROM instance_events WHERE instance_id = $1 ORDER BY id', [id]),
    );
    expect(events.map((e) => e.type)).toEqual([
      'instance.started',
      'step.entered',
      'step.completed',
      'step.entered',
      'step.completed',
      'step.entered',
      'instance.completed',
    ]);
  });
});
