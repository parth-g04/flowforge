import type { FastifyInstance, FastifyRequest } from 'fastify';
import { applyInputDefaults, validateInput } from '@flowforge/dsl';
import { NotFoundError, getPublishedDefinition, withInstanceTx, withTenantTx, type Tx } from '@flowforge/engine';
import { audit } from '../audit.ts';
import type { AuthContext } from '../auth/tokens.ts';
import { doc } from '../openapi.ts';
import { HttpError, can, guard, requireAuth } from '../rbac.ts';
import { CancelBody, IdParams, ListInstancesQuery, StartInstanceBody } from '../schemas.ts';
import type { AppDeps } from '../types.ts';

/** Employees see instances they started or have (had) a human task on; admins/designers see all. */
const VISIBILITY = `($2::boolean OR i.started_by = $3 OR EXISTS (
  SELECT 1 FROM human_tasks h WHERE h.instance_id = i.id AND (h.assignee_user_id = $3 OR h.decided_by = $3 OR h.assignee_role = ANY($4))))`;

async function assertVisible(tx: Tx, auth: AuthContext, id: string): Promise<void> {
  const row = await tx.maybeOne(`SELECT 1 FROM workflow_instances i WHERE i.id = $1 AND ${VISIBILITY}`, [
    id,
    can(auth, 'instances:read_all'),
    auth.userId,
    auth.roles,
  ]);
  if (!row) throw new NotFoundError('instance not found');
}

export function registerInstanceRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.post(
    '/instances',
    {
      schema: doc('instances', 'Start a workflow instance (latest published version)', { body: StartInstanceBody }),
      preHandler: guard('instances:start'),
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const body = StartInstanceBody.parse(req.body);
      const result = await withInstanceTx(deps.pool, auth.tenantId, async (tx) => {
        const def = await getPublishedDefinition(tx, body.definition_key, body.version);
        const input = applyInputDefaults(def.definition.input_schema, body.input);
        const issues = validateInput(def.definition.input_schema, input);
        if (issues.length) throw new HttpError(400, 'invalid input', issues);
        const id = await deps.engine.startInstance(tx, def, input, auth.userId);
        await audit(tx, auth.userId, 'instance.start', 'workflow_instance', id, { key: def.key, version: def.version });
        return { id, definition_key: def.key, definition_version: def.version };
      });
      return reply.code(201).send(result);
    },
  );

  app.get(
    '/instances',
    {
      schema: doc('instances', 'List instances', { querystring: ListInstancesQuery }),
      preHandler: guard('inbox:read'),
    },
    async (req) => {
      const auth = requireAuth(req);
      const q = ListInstancesQuery.parse(req.query);
      return withTenantTx(deps.pool, auth.tenantId, (tx) =>
        tx.query(
          `SELECT i.id, i.status, i.current_steps, i.started_at, i.ended_at, i.updated_at, i.error, i.started_by,
                u.name AS started_by_name, d.key AS definition_key, d.version AS definition_version, d.name AS definition_name
           FROM workflow_instances i
           JOIN workflow_definitions d ON d.id = i.definition_id
           LEFT JOIN users u ON u.id = i.started_by
          WHERE ($1::text IS NULL OR i.status = $1) AND ${VISIBILITY}
            AND ($5::text IS NULL OR d.key = $5) AND ($6::timestamptz IS NULL OR i.started_at < $6)
          ORDER BY i.started_at DESC LIMIT $7`,
          [
            q.status ?? null,
            can(auth, 'instances:read_all'),
            auth.userId,
            auth.roles,
            q.definition_key ?? null,
            q.before ?? null,
            q.limit,
          ],
        ),
      );
    },
  );

  app.get(
    '/instances/:id',
    {
      schema: doc('instances', 'Instance detail with timeline', { params: IdParams }),
      preHandler: guard('inbox:read'),
    },
    async (req) => {
      const auth = requireAuth(req);
      const { id } = IdParams.parse(req.params);
      return withTenantTx(deps.pool, auth.tenantId, async (tx) => {
        await assertVisible(tx, auth, id);
        const instance = await tx.one<Record<string, unknown>>(
          `SELECT i.*, d.key AS definition_key, d.version AS definition_version, d.name AS definition_name, d.definition
           FROM workflow_instances i JOIN workflow_definitions d ON d.id = i.definition_id WHERE i.id = $1`,
          [id],
        );
        const [timeline, humanTasks, tasks, lastEvent] = await Promise.all([
          tx.query(
            `SELECT id, step_id, step_type, kind, attempt, status, input, output, error, worker_id, started_at, ended_at,
                  EXTRACT(EPOCH FROM (ended_at - started_at)) * 1000 AS duration_ms
             FROM step_executions WHERE instance_id = $1 ORDER BY id`,
            [id],
          ),
          tx.query(
            `SELECT h.id, h.step_id, h.title, h.status, h.outcome, h.decision, h.assignee_user_id, h.assignee_role, h.due_at,
                  h.escalation_level, h.created_at, h.decided_at, u.name AS decided_by_name
             FROM human_tasks h LEFT JOIN users u ON u.id = h.decided_by WHERE h.instance_id = $1 ORDER BY h.created_at`,
            [id],
          ),
          tx.query(
            `SELECT id, step_id, kind, status, attempt, max_attempts, run_after, locked_by, locked_until, last_error
             FROM tasks WHERE instance_id = $1 AND status IN ('READY','RUNNING','FAILED') ORDER BY created_at`,
            [id],
          ),
          tx.maybeOne<{ id: string }>('SELECT max(id)::text AS id FROM instance_events WHERE instance_id = $1', [id]),
        ]);
        return {
          ...instance,
          timeline,
          human_tasks: humanTasks,
          open_tasks: tasks,
          last_event_id: lastEvent?.id ?? null,
        };
      });
    },
  );

  app.post(
    '/instances/:id/cancel',
    {
      schema: doc('instances', 'Cancel (runs compensations)', { params: IdParams, body: CancelBody }),
      preHandler: guard('inbox:read'),
    },
    async (req) => {
      const auth = requireAuth(req);
      const { id } = IdParams.parse(req.params);
      const body = CancelBody.parse(req.body ?? {});
      return withInstanceTx(deps.pool, auth.tenantId, async (tx) => {
        await assertVisible(tx, auth, id);
        const st = await deps.engine.loadInstance(tx, id);
        if (!can(auth, 'instances:cancel_any') && st.row.started_by !== auth.userId)
          throw new HttpError(403, 'only the initiator or an admin can cancel');
        const def = await deps.engine.definitionFor(tx, st);
        await deps.engine.cancelInstance(tx, st, def, body.reason ?? `cancelled by ${auth.email}`);
        await deps.engine.save(tx, st);
        await audit(tx, auth.userId, 'instance.cancel', 'workflow_instance', id, { reason: body.reason ?? null });
        return { id, status: st.row.status };
      });
    },
  );

  app.get(
    '/instances/:id/events',
    {
      schema: doc('instances', 'Server-Sent Events stream of instance changes', { params: IdParams }),
      preHandler: guard('inbox:read'),
    },
    async (req, reply) => {
      const auth = requireAuth(req);
      const { id } = IdParams.parse(req.params);
      await withTenantTx(deps.pool, auth.tenantId, (tx) => assertVisible(tx, auth, id));
      let lastId = lastEventId(req);
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        ...corsHeader(req, deps.config.CORS_ORIGIN),
      });
      res.write('retry: 2000\n\n');
      let closed = false;
      let ticks = 0;
      // ServerResponse 'close' fires when the client disconnects (IncomingMessage 'close' fires as soon
      // as the request body is consumed, which for a GET is immediately).
      res.on('close', () => {
        closed = true;
      });
      let failures = 0;
      const pollMs = deps.ssePollMs ?? 500;
      const maxTicks = Math.ceil((30 * 60 * 1000) / pollMs);
      while (!closed && ticks++ < maxTicks) {
        try {
          const events = await withTenantTx(deps.pool, auth.tenantId, (tx) =>
            tx.query<{ id: string; type: string; data: unknown; at: Date }>(
              'SELECT id::text AS id, type, data, at FROM instance_events WHERE instance_id = $1 AND id > $2 ORDER BY id LIMIT 200',
              [id, lastId],
            ),
          );
          for (const e of events) {
            res.write(
              `id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify({ type: e.type, data: e.data, at: e.at })}\n\n`,
            );
            lastId = e.id;
          }
          if (ticks % Math.max(1, Math.round(15_000 / pollMs)) === 0) res.write(': keep-alive\n\n');
          failures = 0;
        } catch (err) {
          req.log.warn({ err }, 'sse poll failed');
          if (++failures >= 5) break;
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
      res.end();
    },
  );
}

/** Hijacked responses bypass @fastify/cors, so echo an allowed Origin ourselves. */
function corsHeader(req: FastifyRequest, allowed: string): Record<string, string> {
  const origin = req.headers.origin;
  return typeof origin === 'string' &&
    allowed
      .split(',')
      .map((o) => o.trim())
      .includes(origin)
    ? { 'access-control-allow-origin': origin, vary: 'Origin' }
    : {};
}

function lastEventId(req: FastifyRequest): string {
  const header = req.headers['last-event-id'];
  const value = typeof header === 'string' ? header : new URL(req.url, 'http://x').searchParams.get('last_event_id');
  return value && /^\d+$/.test(value) ? value : '0';
}
