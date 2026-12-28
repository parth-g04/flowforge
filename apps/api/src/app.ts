import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyInstance } from 'fastify';
import { Counter, Histogram } from 'prom-client';
import { ZodError } from 'zod';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, TenantContextError } from '@flowforge/engine';
import { HttpError } from './rbac.ts';
import { registerAdminRoutes } from './routes/admin.ts';
import { registerAuthRoutes } from './routes/auth.ts';
import { registerDefinitionRoutes } from './routes/definitions.ts';
import { registerDevRoutes } from './routes/dev.ts';
import { registerFileRoutes } from './routes/files.ts';
import { registerHealthRoutes } from './routes/health.ts';
import { registerInboxRoutes } from './routes/inbox.ts';
import { registerInstanceRoutes } from './routes/instances.ts';
import type { AppDeps } from './types.ts';
import './types.ts';

/**
 * Build the Fastify app. Pipeline per request (ARCHITECTURE.md §1):
 *   onRequest: JWT -> request.auth (tenant ctx comes from the token)
 *   preHandler: RBAC guard per route
 *   handler: Zod-validated input -> withTenantTx (SET LOCAL app.tenant_id) -> audit row in same tx
 */
export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      deps.logRequests === false ? false : { level: deps.config.LOG_LEVEL, redact: ['req.headers.authorization'] },
    requestIdHeader: 'x-request-id',
    bodyLimit: 8 * 1024 * 1024,
  });

  // Zod is the validator (AGENTS.md rule 7); route JSON schemas are documentation for OpenAPI only.
  app.setValidatorCompiler(() => (data: unknown) => ({ value: data }));
  app.setSerializerCompiler(() => (data: unknown) => JSON.stringify(data));

  app.decorateRequest('auth', null);
  app.decorateRequest('startedAt', 0n);

  await app.register(cors, { origin: deps.config.CORS_ORIGIN.split(','), credentials: false });
  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'FlowForge API',
        version: '1.0.0',
        description: 'Durable multi-tenant workflow engine for HR & finance approvals.',
      },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      security: [{ bearerAuth: [] }],
      tags: [
        { name: 'auth' },
        { name: 'definitions' },
        { name: 'instances' },
        { name: 'human-tasks' },
        { name: 'files' },
        { name: 'admin' },
        { name: 'ops' },
      ],
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  const httpRequests = new Counter({
    name: 'ff_http_requests_total',
    help: 'HTTP requests',
    labelNames: ['method', 'route', 'status'],
    registers: [deps.registry],
  });
  const httpDuration = new Histogram({
    name: 'ff_http_request_duration_seconds',
    help: 'HTTP request latency',
    labelNames: ['method', 'route'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
    registers: [deps.registry],
  });

  app.addHook('onRequest', async (req) => {
    req.startedAt = process.hrtime.bigint();
    const header = req.headers.authorization;
    let token: string | undefined;
    if (typeof header === 'string' && header.startsWith('Bearer ')) token = header.slice(7);
    // EventSource cannot send headers: the SSE route alone accepts ?access_token=
    else if (req.url.includes('/events?')) {
      const q = new URL(req.url, 'http://x').searchParams.get('access_token');
      if (q) token = q;
    }
    req.auth = token ? await deps.tokens.verifyAccess(token) : null;
  });

  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions?.url ?? 'unmatched';
    const seconds = Number(process.hrtime.bigint() - req.startedAt) / 1e9;
    httpRequests.inc({ method: req.method, route, status: String(reply.statusCode) });
    httpDuration.observe({ method: req.method, route }, seconds);
  });

  app.setErrorHandler((err: unknown, req, reply) => {
    const send = (status: number, error: string, details?: unknown) =>
      reply.code(status).send(details === undefined ? { error } : { error, details });
    if (err instanceof ZodError)
      return send(
        400,
        'validation failed',
        err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    if (err instanceof HttpError) return send(err.statusCode, err.message, err.details ?? undefined);
    if (err instanceof BadRequestError) return send(400, err.message, err.details ?? undefined);
    if (err instanceof NotFoundError) return send(404, err.message);
    if (err instanceof ForbiddenError) return send(403, err.message);
    if (err instanceof ConflictError) return send(409, err.message);
    if (err instanceof TenantContextError) return send(401, 'invalid tenant context');
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode && e.statusCode < 500) return send(e.statusCode, e.message ?? 'bad request');
    req.log.error({ err }, 'unhandled error');
    return send(500, 'internal error');
  });

  registerHealthRoutes(app, deps);
  registerAuthRoutes(app, deps);
  registerDefinitionRoutes(app, deps);
  registerInstanceRoutes(app, deps);
  registerInboxRoutes(app, deps);
  registerFileRoutes(app, deps);
  registerAdminRoutes(app, deps);
  if (deps.config.FF_DEV_CLOCK) registerDevRoutes(app, deps);
  return app;
}
