import type { FastifyInstance } from 'fastify';
import { validateDefinition, type ValidationIssue } from '@flowforge/dsl';
import { NotFoundError, withTenantTx, type Tx } from '@flowforge/engine';
import { audit } from '../audit.ts';
import { doc } from '../openapi.ts';
import { HttpError, can, guard, requireAuth } from '../rbac.ts';
import { DefinitionBody, IdParams } from '../schemas.ts';
import type { AppDeps } from '../types.ts';

interface DefinitionRow {
  id: string;
  key: string;
  version: number;
  name: string;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  definition: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
  published_at: Date | null;
}

const COLUMNS = 'id, key, version, name, status, definition, created_at, updated_at, published_at';
const KEY_RE = /^[a-z][a-z0-9_]{1,62}$/;

/** A draft only needs a key and name to be saved; full validation happens on validate/publish. */
function draftIdentity(def: Record<string, unknown>): { key: string; name: string } {
  const key = def.key;
  const name = def.name;
  if (typeof key !== 'string' || !KEY_RE.test(key)) throw new HttpError(400, 'definition.key must be lower_snake_case');
  if (typeof name !== 'string' || !name.trim()) throw new HttpError(400, 'definition.name is required');
  return { key, name: name.slice(0, 120) };
}

async function loadDefinition(tx: Tx, id: string): Promise<DefinitionRow> {
  const row = await tx.maybeOne<DefinitionRow>(`SELECT ${COLUMNS} FROM workflow_definitions WHERE id = $1`, [id]);
  // RLS makes another tenant's row invisible, so a crafted id is indistinguishable from a missing one.
  if (!row) throw new NotFoundError('definition not found');
  return row;
}

async function publishChecks(tx: Tx, def: Record<string, unknown>): Promise<ValidationIssue[]> {
  const res = validateDefinition(def);
  if (!res.ok) return res.errors;
  const issues: ValidationIssue[] = [];
  for (const [id, step] of Object.entries(res.definition.steps)) {
    if (step.type !== 'subworkflow') continue;
    const found = await tx.maybeOne(`SELECT 1 FROM workflow_definitions WHERE key = $1 AND status = 'PUBLISHED'`, [
      step.definition_key,
    ]);
    if (!found)
      issues.push({ path: `steps.${id}.definition_key`, message: `no published definition "${step.definition_key}"` });
  }
  return issues;
}

/** Definitions CRUD + validate + publish with immutable published versions (Phase 2). */
export function registerDefinitionRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get(
    '/definitions',
    { schema: doc('definitions', 'List definitions (all versions)'), preHandler: guard('definitions:read') },
    async (req) => {
      const auth = requireAuth(req);
      const onlyPublished = !can(auth, 'definitions:write');
      return withTenantTx(deps.pool, auth.tenantId, (tx) =>
        tx.query<Omit<DefinitionRow, 'definition'> & { input_schema: unknown; description: unknown }>(
          `SELECT id, key, version, name, status, created_at, updated_at, published_at,
                definition->'input_schema' AS input_schema, definition->'description' AS description
           FROM workflow_definitions WHERE ($1::boolean = false OR status = 'PUBLISHED') ORDER BY key, version DESC`,
          [onlyPublished],
        ),
      );
    },
  );

  app.post(
    '/definitions',
    {
      schema: doc('definitions', 'Create a new draft version', { body: DefinitionBody }),
      preHandler: guard('definitions:write'),
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const { definition } = DefinitionBody.parse(req.body);
      const { key, name } = draftIdentity(definition);
      const row = await withTenantTx(deps.pool, auth.tenantId, async (tx) => {
        // serialize version allocation per (tenant, key)
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${auth.tenantId}:${key}`]);
        const next = await tx.one<{ v: number }>(
          'SELECT COALESCE(max(version), 0) + 1 AS v FROM workflow_definitions WHERE key = $1',
          [key],
        );
        const stored = { ...definition, version: next.v };
        const created = await tx.one<DefinitionRow>(
          `INSERT INTO workflow_definitions (tenant_id, key, version, name, status, definition, created_by)
         VALUES (ff_current_tenant(), $1, $2, $3, 'DRAFT', $4, $5) RETURNING ${COLUMNS}`,
          [key, next.v, name, JSON.stringify(stored), auth.userId],
        );
        await audit(tx, auth.userId, 'definition.create', 'workflow_definition', created.id, { key, version: next.v });
        return created;
      });
      return reply.code(201).send({ ...row, validation: summarize(validateDefinition(row.definition)) });
    },
  );

  app.get(
    '/definitions/:id',
    {
      schema: doc('definitions', 'Get one definition version', { params: IdParams }),
      preHandler: guard('definitions:read'),
    },
    async (req) => {
      const auth = requireAuth(req);
      const { id } = IdParams.parse(req.params);
      const row = await withTenantTx(deps.pool, auth.tenantId, (tx) => loadDefinition(tx, id));
      if (row.status !== 'PUBLISHED' && !can(auth, 'definitions:write'))
        throw new NotFoundError('definition not found');
      return { ...row, validation: summarize(validateDefinition(row.definition)) };
    },
  );

  app.put(
    '/definitions/:id',
    {
      schema: doc('definitions', 'Update a DRAFT', { params: IdParams, body: DefinitionBody }),
      preHandler: guard('definitions:write'),
    },
    async (req) => {
      const auth = requireAuth(req);
      const { id } = IdParams.parse(req.params);
      const { definition } = DefinitionBody.parse(req.body);
      const { key, name } = draftIdentity(definition);
      const row = await withTenantTx(deps.pool, auth.tenantId, async (tx) => {
        const current = await loadDefinition(tx, id);
        if (current.status !== 'DRAFT')
          throw new HttpError(409, `version ${current.version} is ${current.status} and immutable; create a new draft`);
        if (key !== current.key) throw new HttpError(400, 'definition.key cannot change');
        const updated = await tx.one<DefinitionRow>(
          `UPDATE workflow_definitions SET definition = $2, name = $3, updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`,
          [id, JSON.stringify({ ...definition, version: current.version }), name],
        );
        await audit(tx, auth.userId, 'definition.update', 'workflow_definition', id, { key, version: current.version });
        return updated;
      });
      return { ...row, validation: summarize(validateDefinition(row.definition)) };
    },
  );

  app.post(
    '/definitions/validate',
    {
      schema: doc('definitions', 'Validate an unsaved definition', { body: DefinitionBody }),
      preHandler: guard('definitions:write'),
    },
    async (req) => {
      const { definition } = DefinitionBody.parse(req.body);
      return summarize(validateDefinition(definition));
    },
  );

  app.post(
    '/definitions/:id/validate',
    {
      schema: doc('definitions', 'Validate a stored definition', { params: IdParams }),
      preHandler: guard('definitions:write'),
    },
    async (req) => {
      const auth = requireAuth(req);
      const { id } = IdParams.parse(req.params);
      return withTenantTx(deps.pool, auth.tenantId, async (tx) => {
        const row = await loadDefinition(tx, id);
        const errors = await publishChecks(tx, row.definition);
        return { ok: errors.length === 0, errors };
      });
    },
  );

  app.post(
    '/definitions/:id/publish',
    {
      schema: doc('definitions', 'Publish a DRAFT (validated, then immutable)', { params: IdParams }),
      preHandler: guard('definitions:write'),
    },
    async (req) => {
      const auth = requireAuth(req);
      const { id } = IdParams.parse(req.params);
      return withTenantTx(deps.pool, auth.tenantId, async (tx) => {
        const row = await loadDefinition(tx, id);
        if (row.status !== 'DRAFT') throw new HttpError(409, `already ${row.status}`);
        const errors = await publishChecks(tx, row.definition);
        if (errors.length) throw new HttpError(422, 'definition is invalid', errors);
        const published = await tx.one<DefinitionRow>(
          `UPDATE workflow_definitions SET status = 'PUBLISHED', published_at = now(), updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`,
          [id],
        );
        await audit(tx, auth.userId, 'definition.publish', 'workflow_definition', id, {
          key: row.key,
          version: row.version,
        });
        return published;
      });
    },
  );

  app.post(
    '/definitions/:id/archive',
    {
      schema: doc('definitions', 'Archive a published version (no new instances)', { params: IdParams }),
      preHandler: guard('definitions:write'),
    },
    async (req) => {
      const auth = requireAuth(req);
      const { id } = IdParams.parse(req.params);
      return withTenantTx(deps.pool, auth.tenantId, async (tx) => {
        const row = await loadDefinition(tx, id);
        if (row.status !== 'PUBLISHED') throw new HttpError(409, 'only published versions can be archived');
        const archived = await tx.one<DefinitionRow>(
          `UPDATE workflow_definitions SET status = 'ARCHIVED', updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`,
          [id],
        );
        await audit(tx, auth.userId, 'definition.archive', 'workflow_definition', id, {
          key: row.key,
          version: row.version,
        });
        return archived;
      });
    },
  );
}

function summarize(res: ReturnType<typeof validateDefinition>): { ok: boolean; errors: ValidationIssue[] } {
  return { ok: res.ok, errors: res.errors };
}
