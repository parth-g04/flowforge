import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXAMPLE_DEFINITIONS } from '@flowforge/dsl';
import { PERMISSIONS, type Permission } from '../src/rbac.ts';
import { createApiHarness, PASSWORD, type ApiHarness } from './helpers.ts';

/** Phase 2: role permission matrix + tenant isolation through the API. */
let h: ApiHarness;
let tokens: Record<string, string>;
let globexDefId: string;

beforeAll(async () => {
  h = await createApiHarness();
  const admin = await h.as(h.acme, 'admin');
  // a user with ONLY the approver role (seeded users all have employee too)
  const created = await h.call('POST', '/users', admin, {
    email: 'approver@acme.test',
    name: 'Approver',
    password: PASSWORD,
    roles: ['approver'],
  });
  expect(created.status).toBe(201);
  tokens = {
    admin,
    designer: (await h.login('acme', 'designer@acme.test')).access_token, // designer, employee
    approver: (await h.login('acme', 'approver@acme.test')).access_token, // approver
    employee: (await h.login('acme', 'employee@acme.test')).access_token, // employee
  };
  const gDesigner = await h.as(h.globex, 'designer');
  const gDef = await h.call<{ id: string }>('POST', '/definitions', gDesigner, { definition: EXAMPLE_DEFINITIONS[0] });
  globexDefId = gDef.body.id;
  await h.call('POST', `/definitions/${globexDefId}/publish`, gDesigner);
});
afterAll(() => h.close());

const roleSets: Record<string, string[]> = {
  admin: ['admin'],
  designer: ['designer', 'employee'],
  approver: ['approver'],
  employee: ['employee'],
};
const allowed = (who: string, p: Permission) =>
  roleSets[who]!.some((r) => (PERMISSIONS[p] as readonly string[]).includes(r));

const endpoints: { method: string; url: string; permission: Permission; body?: unknown }[] = [
  { method: 'GET', url: '/definitions', permission: 'definitions:read' },
  {
    method: 'POST',
    url: '/definitions',
    permission: 'definitions:write',
    body: { definition: { key: 'rbac_probe', name: 'Probe' } },
  },
  { method: 'POST', url: '/definitions/validate', permission: 'definitions:write', body: { definition: { key: 'x' } } },
  {
    method: 'POST',
    url: '/instances',
    permission: 'instances:start',
    body: { definition_key: 'does_not_exist', input: {} },
  },
  { method: 'GET', url: '/inbox', permission: 'inbox:read' },
  { method: 'GET', url: '/audit', permission: 'audit:read' },
  { method: 'GET', url: '/admin/users', permission: 'users:manage' },
  { method: 'POST', url: '/users', permission: 'users:manage', body: { email: 'bad' } },
];

describe('RBAC permission matrix', () => {
  for (const who of Object.keys(roleSets)) {
    for (const ep of endpoints) {
      const expectAllowed = allowed(who, ep.permission);
      it(`${who} ${ep.method} ${ep.url} -> ${expectAllowed ? 'allowed' : '403'}`, async () => {
        const res = await h.call(ep.method, ep.url, tokens[who], ep.body);
        if (expectAllowed) expect(res.status).not.toBe(403);
        else expect(res.status).toBe(403);
        expect(res.status).not.toBe(401);
        expect(res.status).toBeLessThan(500);
      });
    }
  }

  it('only admins of the platform tenant may create tenants', async () => {
    const gAdmin = await h.as(h.globex, 'admin');
    const body = {
      slug: 'initech',
      name: 'Initech',
      admin_email: 'root@initech.test',
      admin_password: 'long-enough-password',
    };
    expect((await h.call('POST', '/tenants', gAdmin, body)).status).toBe(403);
    expect((await h.call('POST', '/tenants', tokens.employee, body)).status).toBe(403);
    expect((await h.call('POST', '/tenants', tokens.admin, body)).status).toBe(201);
    expect((await h.login('initech', 'root@initech.test', 'long-enough-password')).access_token).toBeTruthy();
  });
});

describe('tenant isolation through the API', () => {
  it('tenant A cannot read, change or publish tenant B definitions even with a crafted id', async () => {
    for (const who of ['admin', 'designer']) {
      expect((await h.call('GET', `/definitions/${globexDefId}`, tokens[who])).status).toBe(404);
      expect(
        (
          await h.call('PUT', `/definitions/${globexDefId}`, tokens[who], {
            definition: { key: 'leave_request', name: 'x' },
          })
        ).status,
      ).toBe(404);
      expect((await h.call('POST', `/definitions/${globexDefId}/publish`, tokens[who])).status).toBe(404);
      expect((await h.call('POST', `/definitions/${globexDefId}/validate`, tokens[who])).status).toBe(404);
    }
    const list = await h.call<{ id: string }[]>('GET', '/definitions', tokens.admin);
    expect(list.body.some((d) => d.id === globexDefId)).toBe(false);
  });

  it('tenant A cannot start tenant B workflows or see their instances', async () => {
    expect(
      (
        await h.call('POST', '/instances', tokens.employee, {
          definition_key: 'leave_request',
          input: { employee_id: 'employee@acme.test', days: 1 },
        })
      ).status,
    ).toBe(404);
    const gEmp = await h.as(h.globex, 'employee');
    const started = await h.call<{ id: string }>('POST', '/instances', gEmp, {
      definition_key: 'leave_request',
      input: { employee_id: 'employee@globex.test', days: 1 },
    });
    expect(started.status).toBe(201);
    expect((await h.call('GET', `/instances/${started.body.id}`, tokens.admin)).status).toBe(404);
    expect((await h.call('POST', `/instances/${started.body.id}/cancel`, tokens.admin, {})).status).toBe(404);
    const list = await h.call<{ id: string }[]>('GET', '/instances', tokens.admin);
    expect(list.body.some((i) => i.id === started.body.id)).toBe(false);
  });

  it('a token for tenant A with a forged tenant claim is rejected (signature)', async () => {
    const [header, payload, sig] = tokens.admin!.split('.');
    const claims = JSON.parse(Buffer.from(payload!, 'base64url').toString());
    claims.tid = h.globex.id;
    const forged = `${header}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${sig}`;
    expect((await h.call('GET', '/definitions', forged)).status).toBe(401);
  });
});
