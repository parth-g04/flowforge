import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withSystemTx, withTenantTx } from '@flowforge/engine';
import { createTestDb, type TestDb } from '../../../tests/support/db.ts';
import { seedTenant, type SeededTenant } from '../../../tests/support/fixtures.ts';

/**
 * Phase 0 acceptance: Row-Level Security blocks cross-tenant access at the database layer,
 * for the least-privilege roles the services actually use.
 */
let db: TestDb;
let a: SeededTenant;
let b: SeededTenant;

beforeAll(async () => {
  db = await createTestDb();
  a = await seedTenant(db.app, db.admin, 'acme');
  b = await seedTenant(db.app, db.admin, 'globex');
});
afterAll(() => db.close());

describe('row-level security', () => {
  it('service roles have no BYPASSRLS and do not own tables', async () => {
    const roles = await db.admin.query<{ rolname: string; rolbypassrls: boolean; rolsuper: boolean }>(
      `SELECT rolname, rolbypassrls, rolsuper FROM pg_roles WHERE rolname IN ('app_user','queue_role','ff_test_app','ff_test_worker') ORDER BY rolname`,
    );
    expect(roles.rows).toHaveLength(4);
    for (const r of roles.rows) {
      expect(r.rolbypassrls).toBe(false);
      expect(r.rolsuper).toBe(false);
    }
    const owners = await db.admin.query<{ n: string }>(
      `SELECT count(*) AS n FROM pg_tables WHERE schemaname = 'public' AND tableowner IN ('ff_test_app','ff_test_worker','app_user')`,
    );
    expect(owners.rows[0]?.n).toBe('0');
  });

  it('every tenant table has RLS enabled', async () => {
    const res = await db.admin.query<{ relname: string }>(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity
          AND c.relname NOT IN ('pgmigrations', 'ff_dev_clock')`,
    );
    expect(res.rows).toEqual([]);
  });

  it('a tenant sees only its own users', async () => {
    const seen = await withTenantTx(db.app, a.id, (tx) =>
      tx.query<{ email: string }>('SELECT email FROM users ORDER BY email'),
    );
    expect(seen.length).toBe(Object.keys(a.users).length);
    expect(seen.every((u) => u.email.endsWith('@acme.test'))).toBe(true);
  });

  it('cannot read another tenant row even with its exact id', async () => {
    const bAdmin = b.users.admin?.id as string;
    const rows = await withTenantTx(db.app, a.id, (tx) => tx.query('SELECT * FROM users WHERE id = $1', [bAdmin]));
    expect(rows).toEqual([]);
  });

  it('cannot update or insert rows for another tenant', async () => {
    const bAdmin = b.users.admin?.id as string;
    const updated = await withTenantTx(db.app, a.id, (tx) =>
      tx.exec(`UPDATE users SET name = 'pwned' WHERE id = $1`, [bAdmin]),
    );
    expect(updated).toBe(0);
    await expect(
      withTenantTx(db.app, a.id, (tx) =>
        tx.exec(`INSERT INTO users (tenant_id, email, password_hash, name) VALUES ($1, 'x@y.z', 'x', 'x')`, [b.id]),
      ),
    ).rejects.toThrow('row-level security');
  });

  it('without a tenant context every tenant table looks empty', async () => {
    const rows = await withSystemTx(db.app, (tx) => tx.query('SELECT * FROM users'));
    expect(rows).toEqual([]);
    const pooled = await db.app.query('SELECT count(*)::int AS n FROM users');
    expect(pooled.rows[0]).toEqual({ n: 0 });
  });

  it('tenant context does not leak across pooled transactions', async () => {
    await withTenantTx(db.app, a.id, (tx) => tx.query('SELECT 1'));
    const res = await db.app.query<{ t: string | null }>(`SELECT current_setting('app.tenant_id', true) AS t`);
    expect(res.rows[0]?.t ?? '').toBe('');
  });

  it('the API role cannot call queue functions; the worker role can', async () => {
    await expect(db.app.query(`SELECT * FROM ff_claim_tasks('x', 1, now(), 60)`)).rejects.toThrow('permission denied');
    const res = await db.worker.query(`SELECT * FROM ff_claim_tasks('x', 1, now(), 60)`);
    expect(res.rows).toEqual([]);
  });

  it('audit_log is append-only', async () => {
    await withTenantTx(db.app, a.id, (tx) =>
      tx.exec(`INSERT INTO audit_log (tenant_id, action, entity) VALUES (ff_current_tenant(), 'test', 'x')`),
    );
    await expect(withTenantTx(db.app, a.id, (tx) => tx.exec(`DELETE FROM audit_log`))).rejects.toThrow(
      'permission denied',
    );
    await expect(db.admin.query(`UPDATE audit_log SET action = 'tampered'`)).rejects.toThrow('append-only');
  });

  it('rejects malformed tenant ids before touching the database', async () => {
    await expect(withTenantTx(db.app, "x'; DROP TABLE users; --", async () => 1)).rejects.toThrow('invalid tenant id');
  });
});
