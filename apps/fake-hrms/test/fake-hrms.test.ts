import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFakeHrms, type FakeHrms } from '../src/app.ts';

let hrms: FakeHrms;
let base: string;

beforeAll(async () => {
  hrms = createFakeHrms();
  base = await hrms.listen();
});
afterAll(() => hrms.close());

const post = (path: string, key: string | undefined, body: unknown) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
    body: JSON.stringify(body),
  });

describe('fake-hrms', () => {
  it('requires an idempotency key', async () => {
    expect((await post('/payments', undefined, {})).status).toBe(400);
  });

  it('replays repeated keys without repeating the effect', async () => {
    const a = await post('/leave-balance/deduct', 'key-0000001', { employee_id: 'e1', days: 3 });
    const b = await post('/leave-balance/deduct', 'key-0000001', { employee_id: 'e1', days: 3 });
    expect(a.status).toBe(200);
    expect(b.headers.get('idempotent-replayed')).toBe('true');
    expect(await b.json()).toMatchObject({ balance: 17 });
    expect(hrms.effects.filter((e) => e.key === 'key-0000001')).toHaveLength(1);
    const bal = await (await fetch(`${base}/leave-balance/e1`)).json();
    expect(bal).toEqual({ employee_id: 'e1', balance: 17 });
  });

  it('rejects a key reused for another operation', async () => {
    await post('/payments', 'key-0000002', { amount: 1 });
    expect((await post('/employees', 'key-0000002', {})).status).toBe(422);
  });

  it('injects faults before or after the effect', async () => {
    await fetch(`${base}/_admin/faults`, {
      method: 'POST',
      body: JSON.stringify({ path: '/payroll/enroll', status: 503, times: 1, afterEffect: true }),
    });
    const first = await post('/payroll/enroll', 'key-0000003', {});
    const retry = await post('/payroll/enroll', 'key-0000003', {});
    expect(first.status).toBe(503);
    expect(retry.status).toBe(200);
    expect(hrms.effects.filter((e) => e.key === 'key-0000003')).toHaveLength(1);
  });
});
