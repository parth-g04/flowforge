import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { Registry } from 'prom-client';
import { createFakeHrms, type FakeHrms } from '@flowforge/fake-hrms';
import { Engine, MemoryEmailTransport, RecordedAiClient, Worker, createHandlers, systemClock } from '@flowforge/engine';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth/passwords.ts';
import { TokenService } from '../src/auth/tokens.ts';
import { createTestDb, type TestDb } from '../../../tests/support/db.ts';
import { seedTenant, type SeededTenant } from '../../../tests/support/fixtures.ts';

export const PASSWORD = 'correct-horse-battery';
export const JWT_SECRET = 'test-secret-test-secret-test-secret-42';

export interface Res<T = unknown> {
  status: number;
  body: T;
  headers: Record<string, string>;
}

export interface ApiHarness {
  db: TestDb;
  app: FastifyInstance;
  acme: SeededTenant;
  globex: SeededTenant;
  hrms: FakeHrms;
  filesDir: string;
  worker: Worker;
  tokens: TokenService;
  login(tenant: string, email: string, password?: string): Promise<{ access_token: string; refresh_token: string }>;
  as(tenant: SeededTenant, userKey: string): Promise<string>;
  call<T = unknown>(method: string, url: string, token?: string, body?: unknown): Promise<Res<T>>;
  close(): Promise<void>;
}

export async function createApiHarness(): Promise<ApiHarness> {
  const db = await createTestDb();
  const hash = await hashPassword(PASSWORD);
  const acme = await seedTenant(db.app, db.admin, 'acme', hash);
  const globex = await seedTenant(db.app, db.admin, 'globex', hash);
  const registry = new Registry();
  const engine = new Engine({ clock: systemClock });
  const tokens = new TokenService(JWT_SECRET, '15m');
  const filesDir = mkdtempSync(join(tmpdir(), 'ff-api-files-'));
  const app = await buildApp({
    pool: db.app,
    engine,
    clock: systemClock,
    tokens,
    config: {
      REFRESH_TOKEN_TTL_DAYS: 14,
      CORS_ORIGIN: 'http://localhost:5173',
      FILES_DIR: filesDir,
      FF_DEV_CLOCK: false,
      PLATFORM_TENANT_SLUG: 'acme',
      LOG_LEVEL: 'silent',
    },
    registry,
    logRequests: false,
    ssePollMs: 50,
  });
  const hrms = createFakeHrms();
  const hrmsUrl = await hrms.listen();
  const worker = new Worker({
    pool: db.worker,
    engine,
    pollMs: 10,
    handlers: createHandlers({
      env: { HRMS_URL: hrmsUrl },
      allowedHosts: ['127.0.0.1'],
      email: new MemoryEmailTransport(),
      ai: new RecordedAiClient(fileURLToPath(new URL('../../../packages/engine/fixtures/ai', import.meta.url))),
      filesDir,
    }),
  });
  const tokenCache = new Map<string, string>();

  const h: ApiHarness = {
    db,
    app,
    acme,
    globex,
    hrms,
    filesDir,
    worker,
    tokens,
    async login(tenant, email, password = PASSWORD) {
      const res = await h.call<{ access_token: string; refresh_token: string }>('POST', '/auth/login', undefined, {
        tenant,
        email,
        password,
      });
      if (res.status !== 200) throw new Error(`login failed ${res.status} ${JSON.stringify(res.body)}`);
      return res.body;
    },
    async as(tenant, userKey) {
      const k = `${tenant.slug}:${userKey}`;
      const cached = tokenCache.get(k);
      if (cached) return cached;
      const t = (await h.login(tenant.slug, `${userKey}@${tenant.slug}.test`)).access_token;
      tokenCache.set(k, t);
      return t;
    },
    async call(method, url, token, body) {
      const headers: Record<string, string> = {};
      if (token) headers.authorization = `Bearer ${token}`;
      const res = await app.inject({
        method,
        url,
        headers,
        ...(body !== undefined ? { payload: body as object } : {}),
      });
      let parsed: unknown = res.body;
      try {
        parsed = res.body ? JSON.parse(res.body) : undefined;
      } catch {
        parsed = res.body;
      }
      return { status: res.statusCode, body: parsed as never, headers: res.headers as Record<string, string> };
    },
    async close() {
      await worker.stop();
      await app.close();
      await hrms.close();
      await db.close();
    },
  };
  return h;
}
