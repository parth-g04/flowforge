import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenantTx } from '@flowforge/engine';
import { TokenService } from '../src/auth/tokens.ts';
import { createApiHarness, JWT_SECRET, type ApiHarness } from './helpers.ts';

let h: ApiHarness;
beforeAll(async () => {
  h = await createApiHarness();
});
afterAll(() => h.close());

describe('authentication', () => {
  it('logs in and returns a 15-minute access token plus a refresh token', async () => {
    const res = await h.call<{
      access_token: string;
      refresh_token: string;
      expires_in: number;
      user: { roles: string[] };
    }>('POST', '/auth/login', undefined, {
      tenant: 'acme',
      email: 'manager@acme.test',
      password: 'correct-horse-battery',
    });
    expect(res.status).toBe(200);
    expect(res.body.expires_in).toBe(900);
    expect(res.body.refresh_token.startsWith(h.acme.id + '.')).toBe(true);
    const me = await h.call<{ email: string; roles: string[]; tenant_id: string }>('GET', '/me', res.body.access_token);
    expect(me.body).toMatchObject({
      email: 'manager@acme.test',
      roles: ['approver', 'employee'],
      tenant_id: h.acme.id,
    });
  });

  it.each([
    { tenant: 'acme', email: 'manager@acme.test', password: 'wrong-password' },
    { tenant: 'nope', email: 'manager@acme.test', password: 'correct-horse-battery' },
    { tenant: 'globex', email: 'manager@acme.test', password: 'correct-horse-battery' },
    { tenant: 'acme', email: 'ghost@acme.test', password: 'correct-horse-battery' },
  ])('rejects bad credentials ($tenant / $email) with a generic 401', async (body) => {
    const res = await h.call<{ error: string }>('POST', '/auth/login', undefined, body);
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('invalid credentials');
  });

  it('rejects unknown fields and malformed bodies', async () => {
    expect(
      (await h.call('POST', '/auth/login', undefined, { tenant: 'acme', email: 'x@y.z', password: 'p', admin: true }))
        .status,
    ).toBe(400);
    expect((await h.call('POST', '/auth/login', undefined, { tenant: 'acme' })).status).toBe(400);
  });

  it('requires a valid token on protected routes', async () => {
    expect((await h.call('GET', '/definitions')).status).toBe(401);
    expect((await h.call('GET', '/definitions', 'garbage')).status).toBe(401);
    const forged = await new TokenService('another-secret-another-secret-another', '15m').signAccess({
      userId: h.acme.users.admin!.id,
      tenantId: h.acme.id,
      email: 'admin@acme.test',
      name: 'admin',
      roles: ['admin'],
    });
    expect((await h.call('GET', '/definitions', forged)).status).toBe(401);
  });

  it('rejects expired access tokens', async () => {
    const shortLived = await new TokenService(JWT_SECRET, '1s').signAccess({
      userId: h.acme.users.admin!.id,
      tenantId: h.acme.id,
      email: 'admin@acme.test',
      name: 'admin',
      roles: ['admin'],
    });
    expect((await h.call('GET', '/definitions', shortLived)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 2100));
    expect((await h.call('GET', '/definitions', shortLived)).status).toBe(401);
  });

  it('rotates refresh tokens and revokes the whole family on reuse', async () => {
    const first = await h.login('acme', 'employee@acme.test');
    const second = await h.call<{ refresh_token: string; access_token: string }>('POST', '/auth/refresh', undefined, {
      refresh_token: first.refresh_token,
    });
    expect(second.status).toBe(200);
    expect(second.body.refresh_token).not.toBe(first.refresh_token);

    // replaying the old token = theft signal: 401 and the newer token dies too
    const replay = await h.call<{ error: string }>('POST', '/auth/refresh', undefined, {
      refresh_token: first.refresh_token,
    });
    expect(replay.status).toBe(401);
    expect(replay.body.error).toMatch(/reuse detected/);
    expect(
      (await h.call('POST', '/auth/refresh', undefined, { refresh_token: second.body.refresh_token })).status,
    ).toBe(401);

    const events = await withTenantTx(h.db.app, h.acme.id, (tx) =>
      tx.query<{ action: string }>(`SELECT action FROM audit_log WHERE action LIKE 'auth.%' ORDER BY id`),
    );
    expect(events.map((e) => e.action)).toContain('auth.refresh_reuse_detected');
  });

  it('logout revokes the refresh token', async () => {
    const s = await h.login('acme', 'hr@acme.test');
    expect((await h.call('POST', '/auth/logout', undefined, { refresh_token: s.refresh_token })).status).toBe(204);
    expect((await h.call('POST', '/auth/refresh', undefined, { refresh_token: s.refresh_token })).status).toBe(401);
  });

  it('stores only hashes of refresh tokens and passwords', async () => {
    const s = await h.login('acme', 'ceo@acme.test');
    const rows = await h.db.admin.query<{ token_hash: string }>('SELECT token_hash FROM refresh_tokens');
    expect(rows.rows.some((r) => r.token_hash.includes(s.refresh_token.split('.')[1] ?? '###'))).toBe(false);
    const users = await h.db.admin.query<{ password_hash: string }>('SELECT password_hash FROM users LIMIT 1');
    expect(users.rows[0]?.password_hash).not.toContain('correct-horse');
  });
});
