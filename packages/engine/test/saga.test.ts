import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXAMPLE_DEFINITIONS } from '@flowforge/dsl';
import { withInstanceTx, withTenantTx } from '@flowforge/engine';
import { createHarness, type Harness } from './harness.ts';

/** Phase 5: parallel fork/join (all|any), saga compensation, cancel, version pinning. */
let h: Harness;
const onboarding = EXAMPLE_DEFINITIONS[1];
const input = (n: string) => ({
  name: n,
  email: `${n}@acme.test`,
  department: 'engineering',
  laptop_model: 'thinkpad-x1',
});

beforeAll(async () => {
  h = await createHarness();
  await h.publish(onboarding);
  await h.publish({
    key: 'race',
    name: 'Race',
    start: 'fork',
    steps: {
      fork: { type: 'parallel', branches: ['fast', 'slow'], join: 'any', next: 'after' },
      fast: { type: 'http', url: '${env.HRMS_URL}/payroll/events', body: { e: 'fast' } },
      slow: { type: 'human_task', assignee: { role: 'hr' }, outcomes: ['done'], next: { done: 'slow_tail' } },
      slow_tail: { type: 'set_vars', vars: { slow: true } },
      after: { type: 'set_vars', vars: { joined: true }, next: 'end' },
      end: { type: 'end' },
    },
  });
  await h.publish(versioned('v1_done'), 1);
});
afterAll(() => h.close());

function versioned(finalStep: string): Record<string, unknown> {
  return {
    key: 'pinned',
    name: 'Pinned',
    start: 'ask',
    steps: {
      ask: { type: 'human_task', assignee: { role: 'hr' }, outcomes: ['ok'], next: { ok: finalStep } },
      [finalStep]: { type: 'end', result: finalStep },
    },
  };
}

const effectPaths = (id: string) => h.hrms.effects.filter((e) => e.instanceId === id).map((e) => e.path);

describe('saga compensation', () => {
  it('onboarding fails at payroll -> laptop, IT account and employee record are compensated in reverse order', async () => {
    h.hrms.faults.push({ path: '/payroll/enroll', status: 500, times: -1, afterEffect: false });
    const id = await h.start('employee_onboarding', input('ravi'));
    for (let i = 0; i < 5; i++) {
      await h.settle();
      h.manual?.advance(10_000);
    }
    h.hrms.faults.length = 0;

    const inst = await h.instance(id);
    expect(inst.status).toBe('FAILED');
    expect(inst.error).toMatch(/step setup_payroll failed/);

    const ex = await h.executions(id);
    const completed = ex.filter((e) => e.kind === 'EXECUTE' && e.status === 'SUCCEEDED').map((e) => e.step_id);
    expect(completed[0]).toBe('create_employee_record');
    const compensations = ex.filter((e) => e.kind === 'COMPENSATE' && e.status === 'SUCCEEDED').map((e) => e.step_id);
    const undo: Record<string, string> = {
      create_employee_record: 'delete_employee_record',
      create_it_account: 'disable_it_account',
      order_laptop: 'cancel_laptop_order',
    };
    expect(compensations).toEqual(
      completed
        .filter((s) => undo[s])
        .reverse()
        .map((s) => undo[s]),
    );

    // the external ledger shows every effect exactly once, compensations after the originals
    const paths = effectPaths(id);
    expect(paths.slice(-3)).toEqual(
      compensations.map(
        (c) =>
          ({
            delete_employee_record: '/employees/delete',
            disable_it_account: '/it/accounts/disable',
            cancel_laptop_order: '/laptops/cancel',
          })[c],
      ),
    );
    expect(paths).not.toContain('/payroll/enroll');
    expect(new Set(h.hrms.effects.filter((e) => e.instanceId === id).map((e) => e.key)).size).toBe(paths.length);
    expect(effectPaths(id).filter((p) => p === '/laptops/order')).toHaveLength(1);
  });

  it('compensation steps retry on their own', async () => {
    h.hrms.faults.push({ path: '/payroll/enroll', status: 400, times: 1, afterEffect: false });
    h.hrms.faults.push({ path: '/laptops/cancel', status: 503, times: 2, afterEffect: false });
    const id = await h.start('employee_onboarding', input('meera'));
    for (let i = 0; i < 8; i++) {
      await h.settle();
      h.manual?.advance(30_000);
    }
    const ex = await h.executions(id);
    const cancel = ex.filter((e) => e.step_id === 'cancel_laptop_order').map((e) => e.status);
    expect(cancel).toEqual(['RETRYING', 'RETRYING', 'SUCCEEDED']);
    expect((await h.instance(id)).status).toBe('FAILED');
    expect(effectPaths(id).filter((p) => p === '/laptops/cancel')).toHaveLength(1);
  });

  it('cancelling an instance compensates completed work and ends CANCELLED', async () => {
    h.hrms.faults.push({ path: '/payroll/enroll', status: 503, times: -1, afterEffect: false });
    const id = await h.start('employee_onboarding', input('arjun'));
    await h.settle(); // employee record, IT account and laptop done; payroll waiting for retry
    await withInstanceTx(h.db.app, h.tenant.id, async (tx) => {
      const st = await h.engine.loadInstance(tx, id);
      const def = await h.engine.definitionFor(tx, st);
      await h.engine.cancelInstance(tx, st, def, 'cancelled by HR');
      await h.engine.save(tx, st);
    });
    expect((await h.instance(id)).status).toBe('COMPENSATING');
    await h.settle();
    h.hrms.faults.length = 0;
    h.manual?.advance(60_000);
    await h.settle();
    const inst = await h.instance(id);
    expect(inst.status).toBe('CANCELLED');
    const paths = effectPaths(id);
    expect(
      paths.filter((p) => ['/employees/delete', '/it/accounts/disable', '/laptops/cancel'].includes(p)),
    ).toHaveLength(3);
    expect(paths).not.toContain('/payroll/enroll');
    const live = await withTenantTx(h.db.app, h.tenant.id, (tx) =>
      tx.query(`SELECT id FROM tasks WHERE instance_id = $1 AND status IN ('READY','RUNNING')`, [id]),
    );
    expect(live).toEqual([]);
  });
});

describe('parallel join', () => {
  it('join "any" continues on the first branch and cancels the others', async () => {
    const id = await h.start('race', {});
    await h.settle();
    const inst = await h.instance(id);
    expect(inst.status).toBe('COMPLETED');
    expect(inst.vars).toEqual({ joined: true });
    const [ht] = await h.humanTasks(id);
    expect(ht?.status).toBe('CANCELLED');
  });

  it('join correctness under concurrency: 100 runs of a 3-branch fork with 4 real workers', async () => {
    const real = await import('./harness.ts').then((m) => m.createHarness({ realClock: true }));
    try {
      await real.publish(onboarding);
      const N = 100;
      const ids: string[] = [];
      for (let i = 0; i < N; i++) ids.push(await real.start('employee_onboarding', input(`p${i}`)));
      const workers = [1, 2, 3, 4].map((n) => real.worker(`jw${n}`, { concurrency: 6, batchSize: 3, pollMs: 2 }));
      workers.forEach((w) => w.start());
      const deadline = Date.now() + 90_000;
      for (;;) {
        const r = await withTenantTx(real.db.app, real.tenant.id, (tx) =>
          tx.one<{ n: number }>(
            `SELECT count(*)::int AS n FROM workflow_instances WHERE id = ANY($1) AND status IN ('COMPLETED','FAILED')`,
            [ids],
          ),
        );
        if (r.n === N || Date.now() > deadline) break;
        await new Promise((res) => setTimeout(res, 100));
      }
      await Promise.all(workers.map((w) => w.stop()));
      const stats = await withTenantTx(real.db.app, real.tenant.id, (tx) =>
        tx.query<{ status: string; n: number }>(
          `SELECT status, count(*)::int AS n FROM workflow_instances WHERE id = ANY($1) GROUP BY 1`,
          [ids],
        ),
      );
      expect(stats).toEqual([{ status: 'COMPLETED', n: N }]);
      const welcome = await withTenantTx(real.db.app, real.tenant.id, (tx) =>
        tx.query<{ instance_id: string; n: number }>(
          `SELECT instance_id, count(*)::int AS n FROM step_executions WHERE instance_id = ANY($1) AND step_id = 'welcome_email' AND status = 'SUCCEEDED' GROUP BY 1`,
          [ids],
        ),
      );
      expect(welcome.length).toBe(N);
      expect(welcome.every((w) => w.n === 1)).toBe(true);
      const joins = await withTenantTx(real.db.app, real.tenant.id, (tx) =>
        tx.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM step_executions WHERE instance_id = ANY($1) AND kind = 'JOIN' AND status = 'SUCCEEDED'`,
          [ids],
        ),
      );
      expect(joins[0]?.n).toBe(3 * N);
    } finally {
      await real.close();
    }
  });
});

describe('versioning', () => {
  it('running instances stay pinned to the version they started with', async () => {
    const oldId = await h.start('pinned', {});
    await h.settle();
    await h.publish(versioned('v2_done'), 2);
    const newId = await h.start('pinned', {});
    await h.settle();
    for (const id of [oldId, newId]) {
      const [ht] = await h.humanTasks(id);
      await withInstanceTx(h.db.app, h.tenant.id, (tx) =>
        h.engine.decideHumanTask(tx, ht!.id, { userId: h.tenant.users.hr!.id, roles: ['hr'] }, 'ok', {}),
      );
    }
    await h.settle();
    expect(((await h.instance(oldId)).context as { result?: unknown }).result).toBe('v1_done');
    expect(((await h.instance(newId)).context as { result?: unknown }).result).toBe('v2_done');
  });
});
