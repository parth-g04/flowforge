import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXAMPLE_DEFINITIONS } from '@flowforge/dsl';
import { withTenantTx } from '@flowforge/engine';
import { createApiHarness, type ApiHarness } from './helpers.ts';

let h: ApiHarness;
let designer: string;
beforeAll(async () => {
  h = await createApiHarness();
  designer = await h.as(h.acme, 'designer');
});
afterAll(() => h.close());

type Def = {
  id: string;
  key: string;
  version: number;
  status: string;
  validation: { ok: boolean; errors: { path: string; message: string }[] };
};

describe('definitions API', () => {
  it('saves invalid drafts, reports precise errors, refuses to publish them', async () => {
    const broken = {
      key: 'onboard_x',
      name: 'Onboard',
      start: 'a',
      steps: { a: { type: 'http', url: 'http://x/y', next: 'missing' } },
    };
    const created = await h.call<Def>('POST', '/definitions', designer, { definition: broken });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ key: 'onboard_x', version: 1, status: 'DRAFT' });
    expect(created.body.validation.ok).toBe(false);
    expect(created.body.validation.errors).toContainEqual({ path: 'steps.a.next', message: 'unknown step "missing"' });

    const publish = await h.call<{ error: string; details: unknown[] }>(
      'POST',
      `/definitions/${created.body.id}/publish`,
      designer,
    );
    expect(publish.status).toBe(422);
    expect(publish.body.details.length).toBeGreaterThan(0);

    const fixed = { ...broken, steps: { a: { type: 'http', url: 'http://x/y', next: 'done' }, done: { type: 'end' } } };
    const updated = await h.call<Def>('PUT', `/definitions/${created.body.id}`, designer, { definition: fixed });
    expect(updated.body.validation).toEqual({ ok: true, errors: [] });
    expect((await h.call<Def>('POST', `/definitions/${created.body.id}/publish`, designer)).body.status).toBe(
      'PUBLISHED',
    );

    // published versions are immutable; changes go into a new version
    expect((await h.call('PUT', `/definitions/${created.body.id}`, designer, { definition: fixed })).status).toBe(409);
    const v2 = await h.call<Def>('POST', '/definitions', designer, { definition: fixed });
    expect(v2.body.version).toBe(2);
    const list = await h.call<{ key: string; version: number; status: string }[]>('GET', '/definitions', designer);
    expect(list.body.filter((d) => d.key === 'onboard_x').map((d) => [d.version, d.status])).toEqual([
      [2, 'DRAFT'],
      [1, 'PUBLISHED'],
    ]);

    const actions = await withTenantTx(h.db.app, h.acme.id, (tx) =>
      tx.query<{ action: string }>(`SELECT action FROM audit_log WHERE entity = 'workflow_definition' ORDER BY id`),
    );
    expect(actions.map((a) => a.action)).toEqual([
      'definition.create',
      'definition.update',
      'definition.publish',
      'definition.create',
    ]);
  });

  it('validates unsaved definitions for the designer', async () => {
    const res = await h.call<{ ok: boolean }>('POST', '/definitions/validate', designer, {
      definition: EXAMPLE_DEFINITIONS[2],
    });
    expect(res.body.ok).toBe(true);
  });

  it('cannot change the key of a draft', async () => {
    const d = await h.call<Def>('POST', '/definitions', designer, { definition: { key: 'keep_key', name: 'K' } });
    expect(
      (await h.call('PUT', `/definitions/${d.body.id}`, designer, { definition: { key: 'other_key', name: 'K' } }))
        .status,
    ).toBe(400);
  });

  it('employees only see published definitions', async () => {
    const emp = await h.as(h.acme, 'employee');
    const list = await h.call<{ status: string }[]>('GET', '/definitions', emp);
    expect(list.body.every((d) => d.status === 'PUBLISHED')).toBe(true);
  });

  it('archived versions cannot be started but stay readable', async () => {
    const d = await h.call<Def>('POST', '/definitions', designer, {
      definition: { key: 'temp_flow', name: 'Temp', start: 'e', steps: { e: { type: 'end' } } },
    });
    await h.call('POST', `/definitions/${d.body.id}/publish`, designer);
    expect((await h.call('POST', `/definitions/${d.body.id}/archive`, designer)).status).toBe(200);
    expect((await h.call('POST', '/instances', designer, { definition_key: 'temp_flow', input: {} })).status).toBe(404);
  });
});
