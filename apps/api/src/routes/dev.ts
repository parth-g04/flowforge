import type { FastifyInstance } from 'fastify';
import { parseDuration } from '@flowforge/dsl';
import { advanceDevClock, resetDevClock, withTenantTx } from '@flowforge/engine';
import { audit } from '../audit.ts';
import { doc } from '../openapi.ts';
import { guard, requireAuth } from '../rbac.ts';
import { ClockAdvanceBody } from '../schemas.ts';
import type { AppDeps } from '../types.ts';

/** Dev/demo only (FF_DEV_CLOCK=true): fast-forward business time to trigger SLA escalations. */
export function registerDevRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get('/dev/clock', { schema: doc('ops', 'Current (possibly fast-forwarded) business time') }, async () => ({
    now: deps.clock.now().toISOString(),
    offset_ms: deps.devClock?.offset ?? 0,
  }));

  app.post(
    '/dev/clock/advance',
    {
      schema: doc('ops', 'Fast-forward the shared dev clock', { body: ClockAdvanceBody }),
      preHandler: guard('clock:advance'),
    },
    async (req) => {
      const auth = requireAuth(req);
      const body = ClockAdvanceBody.parse(req.body);
      if (body.reset) await resetDevClock(deps.pool);
      const offset = await advanceDevClock(deps.pool, body.reset ? 0 : parseDuration(body.duration));
      await deps.devClock?.refresh();
      await withTenantTx(deps.pool, auth.tenantId, (tx) =>
        audit(tx, auth.userId, 'dev.clock_advance', 'clock', null, { duration: body.duration, offset_ms: offset }),
      );
      return { now: deps.clock.now().toISOString(), offset_ms: offset };
    },
  );
}
