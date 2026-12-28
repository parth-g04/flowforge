import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXAMPLE_DEFINITIONS } from '@flowforge/dsl';
import { buildChatRequest, storeFile, withInstanceTx, withTenantTx } from '@flowforge/engine';
import { createHarness, type Harness } from './harness.ts';

/** Phase 6: ai_extract with recorded responses, confidence fallback, amount-based routing. */
let h: Harness;
const receipts = fileURLToPath(new URL('../fixtures/receipts/', import.meta.url));

beforeAll(async () => {
  h = await createHarness();
  await h.publish(EXAMPLE_DEFINITIONS[2]);
});
afterAll(() => h.close());

const u = (k: string) => h.tenant.users[k] as { id: string; email: string };

async function upload(name: string): Promise<string> {
  const file = await withTenantTx(h.db.app, h.tenant.id, (tx) =>
    storeFile(tx, h.filesDir, {
      filename: name,
      contentType: 'text/plain',
      content: readFileSync(receipts + name),
      uploadedBy: u('employee').id,
    }),
  );
  return file.id;
}

async function decide(htId: string, who: string, roles: string[], outcome: string, data: Record<string, unknown> = {}) {
  await withInstanceTx(h.db.app, h.tenant.id, (tx) =>
    h.engine.decideHumanTask(tx, htId, { userId: u(who).id, roles }, outcome, data),
  );
}

async function openTask(id: string) {
  return (await h.humanTasks(id)).find((t) => t.status === 'OPEN');
}

describe('ai_extract expense flow', () => {
  it('a high-confidence receipt over 5000 needs finance approval, then the manager', async () => {
    const id = await h.start('expense_reimbursement', {
      employee_id: u('employee').email,
      receipt_file_id: await upload('hotel_taj.txt'),
    });
    await h.settle();
    const inst = await h.instance(id);
    expect(inst.vars).toEqual({
      expense: {
        merchant: 'Taj Lands End',
        date: '2026-03-14',
        total_amount: 7450,
        currency: 'INR',
        category: 'lodging',
      },
    });
    const fin = await openTask(id);
    expect(fin).toMatchObject({ step_id: 'finance_approval', assignee_role: 'finance' });
    await decide(fin!.id, 'finance', ['finance'], 'approved');
    await h.settle();
    const mgr = await openTask(id);
    expect(mgr).toMatchObject({ step_id: 'manager_approval', assignee_user_id: u('manager').id });
    await decide(mgr!.id, 'manager', ['approver'], 'approved');
    await h.settle();
    expect((await h.instance(id)).status).toBe('COMPLETED');
    const pay = h.hrms.effects.find((e) => e.instanceId === id && e.path === '/payments');
    expect(pay?.body).toEqual({
      employee_id: u('employee').email,
      amount: 7450,
      currency: 'INR',
      merchant: 'Taj Lands End',
    });
  });

  it('a small receipt goes straight to the manager', async () => {
    const id = await h.start('expense_reimbursement', {
      employee_id: u('employee').email,
      receipt_file_id: await upload('lunch_cafe.txt'),
    });
    await h.settle();
    expect((await openTask(id))?.step_id).toBe('manager_approval');
  });

  it('low confidence routes to manual entry, prefilled with the model guess', async () => {
    const id = await h.start('expense_reimbursement', {
      employee_id: u('employee').email,
      receipt_file_id: await upload('blurry_scan.txt'),
    });
    await h.settle();
    const manual = await openTask(id);
    expect(manual).toMatchObject({ step_id: 'manual_entry', assignee_user_id: u('employee').id });
    expect((manual?.form as { prefill?: { merchant?: string } }).prefill?.merchant).toBe('Starbucks');
    const out = (await h.executions(id)).find((e) => e.step_id === 'extract_receipt')?.output as {
      low_confidence: boolean;
      reason: string;
    };
    expect(out).toMatchObject({ low_confidence: true, reason: 'confidence 0.42 < 0.8' });

    await decide(manual!.id, 'employee', ['employee'], 'submitted', {
      merchant: 'Starbucks',
      date: '2026-03-01',
      total_amount: '770',
      currency: 'INR',
      category: 'meals',
    });
    await h.settle();
    expect((await h.instance(id)).vars).toMatchObject({ expense: { total_amount: 770 } });
    expect((await openTask(id))?.step_id).toBe('manager_approval');
  });

  it('output that fails Zod validation also falls back to manual entry', async () => {
    const id = await h.start('expense_reimbursement', {
      employee_id: u('employee').email,
      receipt_file_id: await upload('bad_date.txt'),
    });
    await h.settle();
    const out = (await h.executions(id)).find((e) => e.step_id === 'extract_receipt')?.output as {
      low_confidence: boolean;
      reason: string;
    };
    expect(out.low_confidence).toBe(true);
    expect(out.reason).toMatch(/date: date must be YYYY-MM-DD/);
    expect((await openTask(id))?.step_id).toBe('manual_entry');
  });

  it('an unrecorded file is treated as low confidence, not a crash', async () => {
    const id = await withTenantTx(h.db.app, h.tenant.id, (tx) =>
      storeFile(tx, h.filesDir, {
        filename: 'new.txt',
        contentType: 'text/plain',
        content: Buffer.from('never seen'),
        uploadedBy: null,
      }),
    ).then((f) => h.start('expense_reimbursement', { employee_id: u('employee').email, receipt_file_id: f.id }));
    await h.settle();
    expect((await openTask(id))?.step_id).toBe('manual_entry');
  });

  it('builds a JSON-schema constrained chat request', () => {
    const req = buildChatRequest('m', {
      filename: 'r.txt',
      contentType: 'text/plain',
      content: Buffer.from('x'),
      sha256: 'y',
    }) as {
      response_format: { type: string; json_schema: { strict: boolean; schema: { required: string[] } } };
    };
    expect(req.response_format.type).toBe('json_schema');
    expect(req.response_format.json_schema.strict).toBe(true);
    expect(req.response_format.json_schema.schema.required).toEqual([
      'merchant',
      'date',
      'total_amount',
      'currency',
      'category',
      'confidence',
    ]);
  });
});

describe('subworkflow', () => {
  it('a parent waits for its child and receives its result', async () => {
    await h.publish({
      key: 'child_wf',
      name: 'Child',
      start: 's',
      steps: { s: { type: 'set_vars', vars: { x: 41 }, next: 'e' }, e: { type: 'end', result: { answer: 42 } } },
    });
    await h.publish({
      key: 'parent_wf',
      name: 'Parent',
      start: 'call_child',
      steps: {
        call_child: {
          type: 'subworkflow',
          definition_key: 'child_wf',
          input: { from: 'parent' },
          save_as: 'child',
          next: 'done',
        },
        done: { type: 'end' },
      },
    });
    const id = await h.start('parent_wf', {});
    await h.settle();
    const inst = await h.instance(id);
    expect(inst.status).toBe('COMPLETED');
    expect(inst.vars).toEqual({ child: { answer: 42 } });
  });
});
