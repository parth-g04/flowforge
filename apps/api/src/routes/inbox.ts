import type { FastifyInstance } from 'fastify';
import { withInstanceTx, withTenantTx } from '@flowforge/engine';
import { audit } from '../audit.ts';
import { doc } from '../openapi.ts';
import { guard, requireAuth } from '../rbac.ts';
import { DecideBody, IdParams } from '../schemas.ts';
import type { AppDeps } from '../types.ts';

export function registerInboxRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get(
    '/inbox',
    {
      schema: doc('human-tasks', 'My open human tasks (assigned to me or one of my roles)'),
      preHandler: guard('inbox:read'),
    },
    async (req) => {
      const auth = requireAuth(req);
      return withTenantTx(deps.pool, auth.tenantId, (tx) =>
        tx.query(
          `SELECT h.id, h.instance_id, h.step_id, h.title, h.status, h.form, h.outcomes, h.due_at, h.created_at, h.escalation_level,
                h.assignee_user_id, h.assignee_role, d.name AS definition_name, d.key AS definition_key, i.input, i.vars,
                u.name AS started_by_name
           FROM human_tasks h
           JOIN workflow_instances i ON i.id = h.instance_id
           JOIN workflow_definitions d ON d.id = i.definition_id
           LEFT JOIN users u ON u.id = i.started_by
          WHERE h.status IN ('OPEN','ESCALATED') AND (h.assignee_user_id = $1 OR h.assignee_role = ANY($2))
          ORDER BY h.due_at NULLS LAST, h.created_at`,
          [auth.userId, auth.roles],
        ),
      );
    },
  );

  app.post(
    '/human-tasks/:id/decide',
    {
      schema: doc('human-tasks', 'Decide a human task', { params: IdParams, body: DecideBody }),
      preHandler: guard('inbox:read'),
    },
    async (req) => {
      const auth = requireAuth(req);
      const { id } = IdParams.parse(req.params);
      const body = DecideBody.parse(req.body);
      return withInstanceTx(deps.pool, auth.tenantId, async (tx) => {
        const res = await deps.engine.decideHumanTask(
          tx,
          id,
          { userId: auth.userId, roles: auth.roles },
          body.outcome,
          body.data,
          body.comment,
        );
        await audit(tx, auth.userId, 'human_task.decide', 'human_task', id, {
          outcome: body.outcome,
          instance_id: res.instanceId,
        });
        return { id, outcome: body.outcome, instance_id: res.instanceId };
      });
    },
  );
}
