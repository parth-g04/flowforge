import type { FastifyInstance } from 'fastify';
import { pgErrorCode, withSystemTx, withTenantTx } from '@flowforge/engine';
import { audit } from '../audit.ts';
import { hashPassword } from '../auth/passwords.ts';
import { doc } from '../openapi.ts';
import { HttpError, guard, requireAuth } from '../rbac.ts';
import { AuditQuery, CreateTenantBody, CreateUserBody, IdParams, UpdateUserBody } from '../schemas.ts';
import type { AppDeps } from '../types.ts';

const USER_COLUMNS = 'id, email, name, roles, manager_id, active, created_at';

export function registerAdminRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get(
    '/audit',
    { schema: doc('admin', 'Audit log', { querystring: AuditQuery }), preHandler: guard('audit:read') },
    async (req) => {
      const auth = requireAuth(req);
      const q = AuditQuery.parse(req.query);
      return withTenantTx(deps.pool, auth.tenantId, (tx) =>
        tx.query(
          `SELECT a.id::text AS id, a.action, a.entity, a.entity_id, a.details, a.at, a.actor_id, u.email AS actor_email
           FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
          WHERE ($1::text IS NULL OR a.entity = $1) AND ($2::text IS NULL OR a.action = $2) AND ($3::timestamptz IS NULL OR a.at >= $3)
          ORDER BY a.id DESC LIMIT $4`,
          [q.entity ?? null, q.action ?? null, q.from ?? null, q.limit],
        ),
      );
    },
  );

  app.get('/admin/users', { schema: doc('admin', 'List users'), preHandler: guard('users:manage') }, async (req) => {
    const auth = requireAuth(req);
    return withTenantTx(deps.pool, auth.tenantId, (tx) => tx.query(`SELECT ${USER_COLUMNS} FROM users ORDER BY name`));
  });

  app.post(
    '/users',
    { schema: doc('admin', 'Create a user in my tenant', { body: CreateUserBody }), preHandler: guard('users:manage') },
    async (req, reply) => {
      const auth = requireAuth(req);
      const body = CreateUserBody.parse(req.body);
      const hash = await hashPassword(body.password);
      const user = await withTenantTx(deps.pool, auth.tenantId, async (tx) => {
        if (body.manager_id && !(await tx.maybeOne('SELECT 1 FROM users WHERE id = $1', [body.manager_id])))
          throw new HttpError(400, 'manager_id not found');
        try {
          const row = await tx.one<{ id: string }>(
            `INSERT INTO users (tenant_id, email, password_hash, name, roles, manager_id) VALUES (ff_current_tenant(), lower($1), $2, $3, $4, $5) RETURNING ${USER_COLUMNS}`,
            [body.email, hash, body.name, body.roles, body.manager_id ?? null],
          );
          await audit(tx, auth.userId, 'user.create', 'user', row.id, { email: body.email, roles: body.roles });
          return row;
        } catch (err) {
          if (pgErrorCode(err) === '23505') throw new HttpError(409, 'email already exists');
          throw err;
        }
      });
      return reply.code(201).send(user);
    },
  );

  app.patch(
    '/users/:id',
    {
      schema: doc('admin', 'Update roles / manager / active', { params: IdParams, body: UpdateUserBody }),
      preHandler: guard('users:manage'),
    },
    async (req) => {
      const auth = requireAuth(req);
      const { id } = IdParams.parse(req.params);
      const body = UpdateUserBody.parse(req.body);
      if (body.manager_id === id) throw new HttpError(400, 'a user cannot manage themselves');
      return withTenantTx(deps.pool, auth.tenantId, async (tx) => {
        const row = await tx.maybeOne<{ id: string }>(
          `UPDATE users SET roles = COALESCE($2, roles), manager_id = CASE WHEN $3::boolean THEN $4::uuid ELSE manager_id END,
                active = COALESCE($5, active), name = COALESCE($6, name)
          WHERE id = $1 RETURNING ${USER_COLUMNS}`,
          [
            id,
            body.roles ?? null,
            body.manager_id !== undefined,
            body.manager_id ?? null,
            body.active ?? null,
            body.name ?? null,
          ],
        );
        if (!row) throw new HttpError(404, 'user not found');
        await audit(tx, auth.userId, 'user.update', 'user', id, body);
        return row;
      });
    },
  );

  app.post(
    '/tenants',
    {
      schema: doc('admin', 'Create a tenant with its first admin (platform admins only)', { body: CreateTenantBody }),
      preHandler: guard('tenants:create'),
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const body = CreateTenantBody.parse(req.body);
      const mine = await withTenantTx(deps.pool, auth.tenantId, (tx) =>
        tx.one<{ slug: string }>('SELECT slug FROM tenants WHERE id = ff_current_tenant()'),
      );
      if (mine.slug !== deps.config.PLATFORM_TENANT_SLUG)
        throw new HttpError(403, 'only admins of the platform tenant can create tenants');
      const hash = await hashPassword(body.admin_password);
      let tenantId: string;
      try {
        tenantId = await withSystemTx(
          deps.pool,
          async (tx) =>
            (await tx.one<{ id: string }>('SELECT ff_create_tenant($1, $2) AS id', [body.slug, body.name])).id,
        );
      } catch (err) {
        if (pgErrorCode(err) === '23505') throw new HttpError(409, 'tenant slug already exists');
        throw err;
      }
      await withTenantTx(deps.pool, tenantId, async (tx) => {
        const admin = await tx.one<{ id: string }>(
          `INSERT INTO users (tenant_id, email, password_hash, name, roles) VALUES (ff_current_tenant(), lower($1), $2, 'Administrator', '{admin,designer,approver,employee}') RETURNING id`,
          [body.admin_email, hash],
        );
        await audit(tx, auth.userId, 'tenant.create', 'tenant', tenantId, {
          slug: body.slug,
          created_by_tenant: auth.tenantId,
          admin_id: admin.id,
        });
      });
      await withTenantTx(deps.pool, auth.tenantId, (tx) =>
        audit(tx, auth.userId, 'tenant.create', 'tenant', tenantId, { slug: body.slug }),
      );
      return reply.code(201).send({ id: tenantId, slug: body.slug, name: body.name });
    },
  );
}
