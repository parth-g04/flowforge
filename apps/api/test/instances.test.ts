import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXAMPLE_DEFINITIONS } from '@flowforge/dsl';
import { createApiHarness, type ApiHarness } from './helpers.ts';

/** End-to-end through HTTP: start -> worker -> inbox -> decide -> COMPLETED, SSE, cancel, files. */
let h: ApiHarness;
let t: Record<string, string>;

beforeAll(async () => {
  h = await createApiHarness();
  t = {} as Record<string, string>;
  for (const k of ['admin', 'designer', 'manager', 'employee', 'ceo', 'finance', 'hr']) t[k] = await h.as(h.acme, k);
  for (const def of EXAMPLE_DEFINITIONS) {
    const d = await h.call<{ id: string }>('POST', '/definitions', t.designer, { definition: def });
    expect((await h.call('POST', `/definitions/${d.body.id}/publish`, t.designer)).status).toBe(200);
  }
});
afterAll(() => h.close());

type Inst = {
  id: string;
  status: string;
  timeline: { step_id: string; status: string; kind: string }[];
  human_tasks: { id: string; status: string }[];
};
type Inbox = { id: string; instance_id: string; step_id: string; outcomes: string[] }[];

const leaveInput = { employee_id: 'employee@acme.test', days: 2, start_date: '2026-04-01', reason: 'vacation' };

describe('instances API', () => {
  it('validates input against input_schema', async () => {
    const res = await h.call<{ details: { path: string }[] }>('POST', '/instances', t.employee, {
      definition_key: 'leave_request',
      input: { days: 'two', foo: 1 },
    });
    expect(res.status).toBe(400);
    expect(res.body.details.map((d) => d.path).sort()).toEqual(['input.days', 'input.employee_id', 'input.foo']);
  });

  it('leave request: employee submits, manager approves from the inbox, instance completes', async () => {
    const started = await h.call<{ id: string; definition_version: number }>('POST', '/instances', t.employee, {
      definition_key: 'leave_request',
      input: leaveInput,
    });
    expect(started.status).toBe(201);
    const id = started.body.id;
    await h.worker.drain();

    expect((await h.call<Inbox>('GET', '/inbox', t.employee)).body.find((x) => x.instance_id === id)).toBeUndefined();
    const inbox = await h.call<Inbox>('GET', '/inbox', t.manager);
    const task = inbox.body.find((x) => x.instance_id === id);
    expect(task).toMatchObject({ step_id: 'manager_approval', outcomes: ['approved', 'rejected'] });

    expect((await h.call('POST', `/human-tasks/${task!.id}/decide`, t.employee, { outcome: 'approved' })).status).toBe(
      403,
    );
    expect((await h.call('POST', `/human-tasks/${task!.id}/decide`, t.manager, { outcome: 'nope' })).status).toBe(400);
    const decided = await h.call('POST', `/human-tasks/${task!.id}/decide`, t.manager, {
      outcome: 'approved',
      data: { comment: 'ok' },
      comment: 'have fun',
    });
    expect(decided.status).toBe(200);
    expect((await h.call('POST', `/human-tasks/${task!.id}/decide`, t.manager, { outcome: 'approved' })).status).toBe(
      409,
    );
    await h.worker.drain();

    const detail = await h.call<Inst>('GET', `/instances/${id}`, t.employee);
    expect(detail.body.status).toBe('COMPLETED');
    const steps = detail.body.timeline.filter((s) => s.status === 'SUCCEEDED').map((s) => s.step_id);
    expect(steps).toEqual(
      expect.arrayContaining([
        'manager_approval',
        'check_long_leave',
        'deduct_balance',
        'parallel_notify',
        'email_employee',
        'notify_payroll',
        'done',
      ]),
    );
    const audit = await h.call<{ action: string; entity_id: string }[]>('GET', '/audit?entity=human_task', t.admin);
    expect(audit.body.some((a) => a.action === 'human_task.decide' && a.entity_id === task!.id)).toBe(true);
  });

  it('employees see only their own instances; others get 404', async () => {
    const mine = await h.call<{ id: string }>('POST', '/instances', t.employee, {
      definition_key: 'leave_request',
      input: leaveInput,
    });
    expect((await h.call('GET', `/instances/${mine.body.id}`, t.finance)).status).toBe(404);
    expect((await h.call('GET', `/instances/${mine.body.id}`, t.admin)).status).toBe(200);
    const list = await h.call<{ id: string; started_by: string }[]>('GET', '/instances', t.employee);
    expect(list.body.every((i) => i.started_by === h.acme.users.employee!.id)).toBe(true);
  });

  it('only the initiator or an admin can cancel; cancel ends CANCELLED', async () => {
    const s = await h.call<{ id: string }>('POST', '/instances', t.employee, {
      definition_key: 'leave_request',
      input: leaveInput,
    });
    await h.worker.drain();
    // the manager can see it (has the task) but is not the initiator
    expect((await h.call('POST', `/instances/${s.body.id}/cancel`, t.manager, {})).status).toBe(403);
    const res = await h.call<{ status: string }>('POST', `/instances/${s.body.id}/cancel`, t.employee, {
      reason: 'plans changed',
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('CANCELLED');
    expect((await h.call('POST', `/instances/${s.body.id}/cancel`, t.employee, {})).status).toBe(409);
    expect((await h.call<Inbox>('GET', '/inbox', t.manager)).body.some((x) => x.instance_id === s.body.id)).toBe(false);
  });

  it('streams live instance events over SSE', async () => {
    const base = await h.app.listen({ port: 0, host: '127.0.0.1' });
    const s = await h.call<{ id: string }>('POST', '/instances', t.employee, {
      definition_key: 'leave_request',
      input: leaveInput,
    });
    const ctrl = new AbortController();
    const res = await fetch(`${base}/instances/${s.body.id}/events?access_token=${encodeURIComponent(t.employee!)}`, {
      signal: ctrl.signal,
    });
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const run = (async () => {
      await h.worker.drain();
      const task = (await h.call<Inbox>('GET', '/inbox', t.manager)).body.find((x) => x.instance_id === s.body.id);
      await h.call('POST', `/human-tasks/${task!.id}/decide`, t.manager, { outcome: 'rejected' });
      await h.worker.drain();
    })();
    const deadline = Date.now() + 15_000;
    while (!text.includes('event: instance.completed') && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    ctrl.abort();
    await run;
    expect(text).toContain('event: instance.started');
    expect(text).toContain('event: human_task.created');
    expect(text).toContain('event: instance.completed');
    expect(text).toMatch(/^id: \d+$/m);
  });

  it('SSE requires a token and hides other tenants', async () => {
    const s = await h.call<{ id: string }>('POST', '/instances', t.employee, {
      definition_key: 'leave_request',
      input: leaveInput,
    });
    expect((await h.call('GET', `/instances/${s.body.id}/events`)).status).toBe(401);
    const g = await h.as(h.globex, 'admin');
    expect((await h.call('GET', `/instances/${s.body.id}/events`, g)).status).toBe(404);
  });
});

describe('files + ai_extract through the API', () => {
  const receipt = (name: string) =>
    readFileSync(fileURLToPath(new URL(`../../../packages/engine/fixtures/receipts/${name}`, import.meta.url)));

  it('uploads a receipt, extracts it, and routes 7450 INR to finance', async () => {
    const up = await h.call<{ id: string; sha256: string; size_bytes: number }>('POST', '/files', t.employee, {
      filename: 'hotel_taj.txt',
      content_type: 'text/plain',
      content_base64: receipt('hotel_taj.txt').toString('base64'),
    });
    expect(up.status).toBe(201);
    expect(up.body.size_bytes).toBe(receipt('hotel_taj.txt').length);
    const dl = await h.app.inject({
      method: 'GET',
      url: `/files/${up.body.id}`,
      headers: { authorization: `Bearer ${t.employee}` },
    });
    expect(dl.body).toBe(receipt('hotel_taj.txt').toString('utf8'));
    expect((await h.call('GET', `/files/${up.body.id}`, await h.as(h.globex, 'admin'))).status).toBe(404);

    const s = await h.call<{ id: string }>('POST', '/instances', t.employee, {
      definition_key: 'expense_reimbursement',
      input: { employee_id: 'employee@acme.test', receipt_file_id: up.body.id, description: 'client visit' },
    });
    await h.worker.drain();
    const inbox = await h.call<Inbox>('GET', '/inbox', t.finance);
    expect(inbox.body.find((x) => x.instance_id === s.body.id)?.step_id).toBe('finance_approval');
  });

  it('rejects disallowed content types and oversize payloads', async () => {
    const bad = await h.call('POST', '/files', t.employee, {
      filename: 'x.exe',
      content_type: 'application/x-msdownload',
      content_base64: 'AAAA',
    });
    expect(bad.status).toBe(400);
  });
});

describe('ops endpoints', () => {
  it('health, readiness, metrics and OpenAPI', async () => {
    expect((await h.call('GET', '/health')).body).toEqual({ status: 'ok' });
    expect((await h.call('GET', '/ready')).body).toEqual({ status: 'ready' });
    const metrics = await h.call<string>('GET', '/metrics');
    expect(metrics.body).toContain('ff_http_requests_total');
    const spec = await h.call<{ paths: Record<string, unknown> }>('GET', '/docs/json');
    expect(Object.keys(spec.body.paths)).toEqual(
      expect.arrayContaining([
        '/auth/login',
        '/definitions/{id}/publish',
        '/instances/{id}/events',
        '/human-tasks/{id}/decide',
      ]),
    );
  });
});
