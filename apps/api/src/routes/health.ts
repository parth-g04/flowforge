import type { FastifyInstance } from 'fastify';
import { doc } from '../openapi.ts';
import type { AppDeps } from '../types.ts';

export function registerHealthRoutes(app: FastifyInstance, deps: AppDeps): void {
  app.get('/health', { schema: doc('ops', 'Liveness', { public: true }) }, async () => ({ status: 'ok' }));
  app.get('/ready', { schema: doc('ops', 'Readiness (database reachable)', { public: true }) }, async (_req, reply) => {
    try {
      await deps.pool.query('SELECT 1');
      return { status: 'ready' };
    } catch {
      return reply.code(503).send({ status: 'database unavailable' });
    }
  });
  app.get('/metrics', { schema: doc('ops', 'Prometheus metrics', { public: true }) }, async (_req, reply) => {
    reply.header('content-type', deps.registry.contentType);
    return reply.send(await deps.registry.metrics());
  });
}
