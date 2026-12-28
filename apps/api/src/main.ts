import { fileURLToPath } from 'node:url';
import { Registry, collectDefaultMetrics } from 'prom-client';
import {
  DevOffsetClock,
  Engine,
  createEngineMetrics,
  createLogger,
  createPool,
  systemClock,
  type Clock,
} from '@flowforge/engine';
import { loadEnvFile } from '../../../scripts/env.ts';
import { buildApp } from './app.ts';
import { TokenService } from './auth/tokens.ts';
import { loadApiConfig } from './config.ts';

loadEnvFile(fileURLToPath(new URL('../../../.env', import.meta.url)));
const config = loadApiConfig();
const log = createLogger('api', config.LOG_LEVEL);
const pool = createPool(config.API_DATABASE_URL, 20, 'flowforge-api');
const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: 'ff_api_' });

let clock: Clock = systemClock;
let devClock: DevOffsetClock | undefined;
if (config.FF_DEV_CLOCK) {
  devClock = new DevOffsetClock(pool);
  await devClock.refresh();
  devClock.start(1000);
  clock = devClock;
}
const engine = new Engine({ clock, log, metrics: createEngineMetrics(registry) });
const app = await buildApp({
  pool,
  engine,
  clock,
  devClock,
  tokens: new TokenService(config.JWT_SECRET, config.ACCESS_TOKEN_TTL),
  config,
  registry,
  log,
});
await app.listen({ port: config.API_PORT, host: config.API_HOST });

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    app
      .close()
      .then(() => pool.end())
      .finally(() => process.exit(0));
  });
}
