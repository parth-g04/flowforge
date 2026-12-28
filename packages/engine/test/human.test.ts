import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXAMPLE_DEFINITIONS } from '@flowforge/dsl';
import { ForbiddenError, Scheduler, withInstanceTx, withTenantTx } from '@flowforge/engine';
import { createHarness, type Harness } from './harness.ts';

/** Phase 4: human tasks, assignee resolution, timers, SLA escalation, scheduler leadership. */
let h: Harness;
const leave = EXAMPLE_DEFINITIONS[0];

beforeAll(async () => {
  h = await createHarness();
  await h.publish(leave);
  await h.publish({
    key: 'waiter',
    name: 'Waiter',
    start: 'pause',
    steps: {
      pause: { type: 'timer', wait: 'PT1H', next: 'after' },
      after: { type: 'set_vars', vars: { woke: true }, next: 'done' },
      done: { type: 'end' },
    },
  });
  await h.publish({
    key: 'auto',
    name: 'Auto decide',
    start: 'ask',
    steps: {
      ask: {
        type: 'human_task',
        assignee: { role: 'hr' },
        outcomes: ['approved', 'rejected'],
        sla: { after: 'PT2H', action: 'auto_outcome', outcome: 'approved' },
        next: { approved: 'yes', rejected: 'no' },
      },
      yes: { type: 'end', result: 'auto-approved' },
      no: { type: 'end' },
    },
  });
});
afterAll(() => h.close());

const u = (k: string) => h.tenant.users[k] as { id: string; email: string };
const actor = (k: string, roles: string[]) => ({ userId: u(k).id, roles });

async function decide(htId: string, who: string, roles: string[], outcome: string, data: Record<string, unknown> = {}) {
  return withInstanceTx(h.db.app, h.tenant.id, (tx) =>
    h.engine.decideHumanTask(tx, htId, actor(who, roles), outcome, data),
  );
}

describe('human tasks', () => {
  it('assigns manager_of, waits, and completes the leave flow after approval', async () => {
    const id = await h.start('leave_request', { employee_id: u('employee').email, days: 2 });
    await h.settle();
    expect((await h.instance(id)).status).toBe('WAITING');
    const [task] = await h.humanTasks(id);
    expect(task).toMatchObject({ step_id: 'manager_approval', status: 'OPEN', assignee_user_id: u('manager').id });

    await expect(decide(task!.id, 'employee', ['employee'], 'approved')).rejects.toThrow(ForbiddenError);
    await decide(task!.id, 'manager', ['approver'], 'approved', { comment: 'enjoy' });
    await h.settle();

    const inst = await h.instance(id);
    expect(inst.status).toBe('COMPLETED');
    const effects = h.hrms.effects
      .filter((e) => e.instanceId === id)
      .map((e) => e.path)
      .sort();
    expect(effects).toEqual(['/leave-balance/deduct', '/payroll/events']);
    expect([...h.email.sent.values()].some((m) => m.to === u('employee').email && m.subject.includes('approved'))).toBe(
      true,
    );
    const joins = (await h.executions(id)).filter((e) => e.kind === 'JOIN' && e.status === 'SUCCEEDED');
    expect(joins).toHaveLength(2);
  });

  it('routes long leave to the hr role and enforces outcomes and forms', async () => {
    const id = await h.start('leave_request', { employee_id: u('employee').email, days: 8 });
    await h.settle();
    const [mgr] = await h.humanTasks(id);
    await expect(decide(mgr!.id, 'manager', ['approver'], 'maybe')).rejects.toThrow('outcome must be one of');
    await expect(decide(mgr!.id, 'manager', ['approver'], 'approved', { hacker: 1 })).rejects.toThrow(
      'invalid form data',
    );
    await decide(mgr!.id, 'manager', ['approver'], 'approved');
    await h.settle();
    const hr = (await h.humanTasks(id)).find((t) => t.step_id === 'hr_approval');
    expect(hr).toMatchObject({ assignee_role: 'hr', assignee_user_id: null, status: 'OPEN' });
    await expect(decide(hr!.id, 'manager', ['approver'], 'approved')).rejects.toThrow(ForbiddenError);
    await decide(hr!.id, 'hr', ['approver', 'hr'], 'rejected');
    await expect(decide(hr!.id, 'hr', ['approver', 'hr'], 'approved')).rejects.toThrow('already DONE');
    await h.settle();
    const inst = await h.instance(id);
    expect(inst.status).toBe('COMPLETED');
    expect((inst.context as { result?: unknown }).result).toEqual({ approved: false });
    expect(h.hrms.effects.some((e) => e.instanceId === id)).toBe(false);
  });

  it('escalates to skip-level after the 48h SLA (reassign + notify + audit)', async () => {
    const id = await h.start('leave_request', { employee_id: u('employee').email, days: 1 });
    await h.settle();
    h.manual?.advance(47 * 3_600_000);
    await h.settle();
    expect((await h.humanTasks(id))[0]?.status).toBe('OPEN');

    h.manual?.advance(2 * 3_600_000);
    await h.settle();
    const [task] = await h.humanTasks(id);
    expect(task).toMatchObject({ status: 'ESCALATED', assignee_user_id: u('ceo').id, escalation_level: 1 });
    expect(
      [...h.email.sent.values()].some((m) => m.to === u('ceo').email && m.subject.startsWith('Escalated to you')),
    ).toBe(true);
    const audit = await withTenantTx(h.db.app, h.tenant.id, (tx) =>
      tx.query<{ action: string; entity_id: string }>(
        `SELECT action, entity_id FROM audit_log WHERE action = 'human_task.escalated'`,
      ),
    );
    expect(audit.map((a) => a.entity_id)).toContain(task!.id);
    expect((await h.metrics.slaEscalations.get()).values[0]?.value).toBeGreaterThanOrEqual(1);

    // the original manager lost the task; the skip-level decides
    await expect(decide(task!.id, 'manager', ['approver'], 'approved')).rejects.toThrow(ForbiddenError);
    await decide(task!.id, 'ceo', ['approver'], 'approved');
    await h.settle();
    expect((await h.instance(id)).status).toBe('COMPLETED');
  });

  it('an SLA can auto-decide instead of escalating', async () => {
    const id = await h.start('auto', {});
    await h.settle();
    h.manual?.advance(2 * 3_600_000 + 1);
    await h.settle();
    const inst = await h.instance(id);
    expect(inst.status).toBe('COMPLETED');
    expect((inst.context as { result?: unknown }).result).toBe('auto-approved');
  });

  it('deciding before the SLA cancels the SLA timer', async () => {
    const id = await h.start('leave_request', { employee_id: u('employee').email, days: 1 });
    await h.settle();
    const [task] = await h.humanTasks(id);
    await decide(task!.id, 'manager', ['approver'], 'rejected');
    h.manual?.advance(100 * 3_600_000);
    await h.settle();
    const timers = await withTenantTx(h.db.app, h.tenant.id, (tx) =>
      tx.query<{ cancelled: boolean; fired: boolean }>('SELECT cancelled, fired FROM timers WHERE instance_id = $1', [
        id,
      ]),
    );
    expect(timers).toEqual([{ cancelled: true, fired: false }]);
    expect((await h.humanTasks(id))[0]?.status).toBe('DONE');
  });
});

describe('timers', () => {
  it('a wait step resumes only after the timer fires', async () => {
    const id = await h.start('waiter', {});
    await h.settle();
    expect((await h.instance(id)).status).toBe('WAITING');
    h.manual?.advance(59 * 60_000);
    await h.settle();
    expect((await h.instance(id)).status).toBe('WAITING');
    h.manual?.advance(60_000);
    await h.settle();
    const inst = await h.instance(id);
    expect(inst.status).toBe('COMPLETED');
    expect(inst.vars).toEqual({ woke: true });
  });
});

describe('scheduler leadership', () => {
  it('exactly one leader; a standby takes over when the leader dies', async () => {
    const a = h.scheduler('sched-a');
    const b = h.scheduler('sched-b');
    expect(await a.ensureLeadership()).toBe(true);
    expect(await b.ensureLeadership()).toBe(false);
    expect((await b.tick()).fired).toBe(0);

    // leader crashes: its session ends, Postgres releases the advisory lock
    await a.resign();
    expect(await b.ensureLeadership()).toBe(true);
    expect(await a.ensureLeadership()).toBe(false);

    // the new leader fires timers created while there was a leadership change
    const id = await h.start('waiter', {});
    await h.worker('w-lead').drain();
    h.manual?.advance(3_600_000);
    const fired = await b.tick();
    expect(fired.fired).toBe(1);
    await h.worker('w-lead2').drain();
    expect((await h.instance(id)).status).toBe('COMPLETED');
    await a.stop();
    await b.stop();
  });

  it('two schedulers running concurrently never fire the same timer twice', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) ids.push(await h.start('waiter', {}));
    await h.worker('w-many').drain();
    h.manual?.advance(3_600_000);
    const s1 = new Scheduler({ pool: h.db.worker, connectionString: h.db.workerUrl, engine: h.engine, id: 's1' });
    const s2 = new Scheduler({ pool: h.db.worker, connectionString: h.db.workerUrl, engine: h.engine, id: 's2' });
    // even bypassing leadership (both fire), row locks + the fired flag make firing exactly-once
    const [r1, r2] = await Promise.all([s1.fireDueTimers(), s2.fireDueTimers()]);
    expect(r1 + r2).toBe(20);
    await h.worker('w-many2').drain();
    const done = await withTenantTx(h.db.app, h.tenant.id, (tx) =>
      tx.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM step_executions WHERE instance_id = ANY($1) AND kind = 'TIMER'`,
        [ids],
      ),
    );
    expect(done.n).toBe(20);
    await s1.stop();
    await s2.stop();
  });
});
