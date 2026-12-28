import type { Clock, DevOffsetClock, Engine, Log, Pool } from '@flowforge/engine';
import type { Registry } from 'prom-client';
import type { AuthContext, TokenService } from './auth/tokens.ts';
import type { ApiConfig } from './config.ts';

declare module 'fastify' {
  interface FastifyRequest {
    auth: AuthContext | null;
    startedAt: bigint;
  }
}

/** Everything routes need, injected (tests build the app with their own pool/clock). */
export interface AppDeps {
  pool: Pool;
  engine: Engine;
  clock: Clock;
  devClock?: DevOffsetClock;
  tokens: TokenService;
  config: Pick<
    ApiConfig,
    'REFRESH_TOKEN_TTL_DAYS' | 'CORS_ORIGIN' | 'FILES_DIR' | 'FF_DEV_CLOCK' | 'PLATFORM_TENANT_SLUG' | 'LOG_LEVEL'
  >;
  registry: Registry;
  log?: Log;
  /** Fastify logger on/off (tests keep it quiet). */
  logRequests?: boolean;
  /** SSE poll interval (ms). */
  ssePollMs?: number;
}
