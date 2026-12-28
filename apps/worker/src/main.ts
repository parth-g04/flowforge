import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Registry } from 'prom-client';
import {
  DevOffsetClock,
  Engine,
  LogEmailTransport,
  MailpitTransport,
  OpenAiCompatibleClient,
  RecordedAiClient,
  Scheduler,
  Worker,
  createEngineMetrics,
  createHandlers,
  createLogger,
  createPool,
  systemClock,
  type AiClient,
  type Clock,
  type EmailTransport,
} from '@flowforge/engine';
import { loadEnvFile } from '../../../scripts/env.ts';
import { loadWorkerConfig } from './config.ts';

/**
 * Worker process: task loop + (leader-elected) scheduler + /metrics. Run as many as you like;
 * they coordinate only through PostgreSQL (SKIP LOCKED claims, leases, advisory-lock leadership).
 */
loadEnvFile(fileURLToPath(new URL('../../../.env', import.meta.url)));
const cfg = loadWorkerConfig();
const log = createLogger('worker', cfg.LOG_LEVEL);
const pool = createPool(cfg.WORKER_DATABASE_URL, cfg.WORKER_CONCURRENCY + 5, 'flowforge-worker');

let clock: Clock = systemClock;
if (cfg.FF_DEV_CLOCK) {
  const dev = new DevOffsetClock(pool);
  await dev.refresh();
  dev.start(1000);
  clock = dev;
  log.warn({ offset_ms: dev.offset }, 'FF_DEV_CLOCK enabled: business time can be fast-forwarded');
}

const registry = new Registry();
const metrics = createEngineMetrics(registry, true);
const engine = new Engine({ clock, log, metrics });

const email: EmailTransport =
  cfg.EMAIL_TRANSPORT === 'mailpit'
    ? new MailpitTransport(cfg.MAILPIT_URL, cfg.EMAIL_FROM)
    : new LogEmailTransport((m) =>
        log.info({ to: m.to, subject: m.subject, idempotency_key: m.idempotencyKey }, 'email (log transport)'),
      );

const fixtures = cfg.AI_FIXTURES_DIR ?? fileURLToPath(new URL('../../../packages/engine/fixtures/ai', import.meta.url));
const live = new OpenAiCompatibleClient(cfg.AI_BASE_URL, cfg.AI_API_KEY, cfg.AI_MODEL);
const ai: AiClient =
  cfg.AI_MODE === 'live' ? live : new RecordedAiClient(fixtures, cfg.AI_MODE === 'record' ? live : undefined);

const workflowEnv: Record<string, string | undefined> = {};
for (const name of cfg.FF_WORKFLOW_ENV) workflowEnv[name] = process.env[name];

const handlers = createHandlers({
  env: workflowEnv,
  allowedHosts: cfg.FF_HTTP_ALLOWED_HOSTS,
  email,
  ai,
  filesDir: cfg.FILES_DIR,
});
const worker = new Worker({
  pool,
  engine,
  handlers,
  workerId: cfg.WORKER_ID,
  concurrency: cfg.WORKER_CONCURRENCY,
  batchSize: cfg.WORKER_BATCH_SIZE,
  leaseSeconds: cfg.FF_LEASE_SECONDS,
  heartbeatSeconds: cfg.FF_HEARTBEAT_SECONDS,
  pollMs: cfg.FF_POLL_MS,
  log,
  metrics,
});
const scheduler = cfg.FF_SCHEDULER
  ? new Scheduler({
      pool,
      connectionString: cfg.WORKER_DATABASE_URL,
      engine,
      id: worker.id,
      reaperSeconds: cfg.FF_REAPER_SECONDS,
      log,
      metrics,
    })
  : undefined;

const server = createServer((req, res) => {
  if (req.url === '/metrics') {
    registry
      .metrics()
      .then((text) => {
        res.writeHead(200, { 'content-type': registry.contentType });
        res.end(text);
      })
      .catch((err: unknown) => {
        res.writeHead(500);
        res.end(String(err));
      });
    return;
  }
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', worker_id: worker.id, leader: scheduler?.isLeader ?? false }));
    return;
  }
  if (req.url === '/ready') {
    pool
      .query('SELECT 1')
      .then(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ready' }));
      })
      .catch(() => {
        res.writeHead(503);
        res.end(JSON.stringify({ status: 'db unavailable' }));
      });
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(cfg.WORKER_METRICS_PORT, () => log.info({ port: cfg.WORKER_METRICS_PORT }, 'metrics listening'));
server.on('error', (err) => log.warn({ err: err.message }, 'metrics server disabled (port in use?)'));

worker.start();
scheduler?.start();
log.info(
  { worker_id: worker.id, concurrency: cfg.WORKER_CONCURRENCY, lease_s: cfg.FF_LEASE_SECONDS },
  'worker started',
);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, 'shutting down: finishing in-flight tasks');
  await worker.stop();
  await scheduler?.stop();
  server.close();
  await pool.end();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
