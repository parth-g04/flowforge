/**
 * `pnpm seed`: two tenants (acme, globex) with a manager hierarchy and the three example workflows
 * published. Idempotent. Dev password for every user: FF_SEED_PASSWORD (default "flowforge123").
 *
 *   ceo ── manager ── employee        hr (role hr)   finance (role finance)   designer   admin
 */
import argon2 from 'argon2';
import { EXAMPLE_DEFINITIONS, validateDefinition } from '@flowforge/dsl';
import { createPool, withSystemTx, withTenantTx } from '@flowforge/engine';
import { loadEnvFile } from './env.ts';

loadEnvFile();
const url = process.env.API_DATABASE_URL ?? process.env.DATABASE_URL;
if (!url) throw new Error('API_DATABASE_URL (or DATABASE_URL) is required');
const password = process.env.FF_SEED_PASSWORD ?? 'flowforge123';
const pool = createPool(url, 2, 'flowforge-seed');

const PEOPLE: { key: string; name: string; roles: string[]; manager?: string }[] = [
  { key: 'admin', name: 'Aditi Admin', roles: ['admin', 'designer', 'approver', 'employee'] },
  { key: 'ceo', name: 'Chitra CEO', roles: ['approver', 'employee'] },
  { key: 'manager', name: 'Manish Manager', roles: ['approver', 'employee'], manager: 'ceo' },
  { key: 'employee', name: 'Esha Employee', roles: ['employee'], manager: 'manager' },
  { key: 'hr', name: 'Harsh HR', roles: ['approver', 'hr', 'employee'], manager: 'ceo' },
  { key: 'finance', name: 'Farah Finance', roles: ['approver', 'finance', 'employee'], manager: 'ceo' },
  { key: 'designer', name: 'Dev Designer', roles: ['designer', 'employee'], manager: 'ceo' },
];

async function seedTenant(slug: string, name: string): Promise<void> {
  const existing = await withSystemTx(pool, (tx) =>
    tx.maybeOne<{ id: string | null }>('SELECT ff_tenant_by_slug($1) AS id', [slug]),
  );
  const tenantId =
    existing?.id ??
    (await withSystemTx(pool, (tx) => tx.one<{ id: string }>('SELECT ff_create_tenant($1, $2) AS id', [slug, name])))
      .id;
  const hash = await argon2.hash(password, { type: argon2.argon2id });
  await withTenantTx(pool, tenantId, async (tx) => {
    const ids: Record<string, string> = {};
    for (const p of PEOPLE) {
      const email = `${p.key}@${slug}.test`;
      const row = await tx.one<{ id: string }>(
        `INSERT INTO users (tenant_id, email, password_hash, name, roles, manager_id)
         VALUES (ff_current_tenant(), $1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, email) DO UPDATE SET roles = EXCLUDED.roles, name = EXCLUDED.name, manager_id = EXCLUDED.manager_id
         RETURNING id`,
        [email, hash, p.name, p.roles, p.manager ? ids[p.manager] : null],
      );
      ids[p.key] = row.id;
    }
    for (const raw of EXAMPLE_DEFINITIONS) {
      const res = validateDefinition(raw);
      if (!res.ok) throw new Error(`example ${(raw as { key: string }).key} is invalid`);
      const def = res.definition;
      const has = await tx.maybeOne('SELECT 1 FROM workflow_definitions WHERE key = $1', [def.key]);
      if (has) continue;
      await tx.exec(
        `INSERT INTO workflow_definitions (tenant_id, key, version, name, status, definition, created_by, published_at)
         VALUES (ff_current_tenant(), $1, 1, $2, 'PUBLISHED', $3, $4, now())`,
        [def.key, def.name, JSON.stringify({ ...def, version: 1 }), ids.admin],
      );
      await tx.exec(
        `INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id, details) VALUES (ff_current_tenant(), $1, 'definition.seed', 'workflow_definition', NULL, $2)`,
        [ids.admin, JSON.stringify({ key: def.key })],
      );
    }
  });
  console.log(`tenant ${slug}: users ${PEOPLE.map((p) => `${p.key}@${slug}.test`).join(', ')}`);
}

await seedTenant('acme', 'Acme Corp');
await seedTenant('globex', 'Globex Inc');
console.log(`password for all seed users: ${password}`);
await pool.end();
