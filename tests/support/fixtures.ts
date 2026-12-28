import { validateDefinition, type WorkflowDefinition } from '@flowforge/dsl';
import { withTenantTx, type Pool } from '@flowforge/engine';

export interface SeededTenant {
  id: string;
  slug: string;
  users: Record<string, { id: string; email: string }>;
}

/**
 * Create a tenant with an org chart:
 *   ceo  <- manager <- employee ; hr ; finance ; designer ; admin
 * Password hashes are placeholders (auth is tested in apps/api).
 */
export async function seedTenant(app: Pool, admin: Pool, slug: string, passwordHash = 'x'): Promise<SeededTenant> {
  const t = await admin.query<{ id: string }>('SELECT ff_create_tenant($1, $2) AS id', [slug, slug.toUpperCase()]);
  const id = t.rows[0]?.id as string;
  const users: SeededTenant['users'] = {};
  await withTenantTx(app, id, async (tx) => {
    const add = async (key: string, roles: string[], managerKey?: string): Promise<void> => {
      const email = `${key}@${slug}.test`;
      const row = await tx.one<{ id: string }>(
        `INSERT INTO users (tenant_id, email, password_hash, name, manager_id, roles) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [id, email, passwordHash, key, managerKey ? users[managerKey]?.id : null, roles],
      );
      users[key] = { id: row.id, email };
    };
    await add('admin', ['admin']);
    await add('ceo', ['approver', 'employee']);
    await add('manager', ['approver', 'employee'], 'ceo');
    await add('employee', ['employee'], 'manager');
    await add('hr', ['approver', 'hr', 'employee'], 'ceo');
    await add('finance', ['approver', 'finance', 'employee'], 'ceo');
    await add('designer', ['designer', 'employee'], 'ceo');
  });
  return { id, slug, users };
}

/** Insert and publish a definition in a tenant; returns the definition row id. */
export async function publishDefinition(
  app: Pool,
  tenantId: string,
  def: unknown,
  version = 1,
): Promise<{ id: string; definition: WorkflowDefinition }> {
  const res = validateDefinition(def);
  if (!res.ok) throw new Error(`invalid test definition: ${JSON.stringify(res.errors)}`);
  const d = res.definition;
  const row = await withTenantTx(app, tenantId, (tx) =>
    tx.one<{ id: string }>(
      `INSERT INTO workflow_definitions (tenant_id, key, version, name, status, definition, published_at)
       VALUES (ff_current_tenant(), $1, $2, $3, 'PUBLISHED', $4, now()) RETURNING id`,
      [d.key, version, d.name, JSON.stringify(d)],
    ),
  );
  return { id: row.id, definition: d };
}
