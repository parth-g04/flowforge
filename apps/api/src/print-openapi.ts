/** `pnpm --filter @flowforge/api openapi`: write the OpenAPI document without a database. */
import { Registry } from 'prom-client';
import { Engine, createPool, systemClock } from '@flowforge/engine';
import { buildApp } from './app.ts';
import { TokenService } from './auth/tokens.ts';

const pool = createPool('postgres://unused:unused@127.0.0.1:1/unused', 1);
const app = await buildApp({
  pool,
  engine: new Engine({ clock: systemClock }),
  clock: systemClock,
  tokens: new TokenService('x'.repeat(32), '15m'),
  config: {
    REFRESH_TOKEN_TTL_DAYS: 14,
    CORS_ORIGIN: '*',
    FILES_DIR: '.',
    FF_DEV_CLOCK: true,
    PLATFORM_TENANT_SLUG: 'acme',
    LOG_LEVEL: 'silent',
  },
  registry: new Registry(),
  logRequests: false,
});
await app.ready();
process.stdout.write(JSON.stringify(app.swagger(), null, 2) + '\n');
await app.close();
await pool.end();
