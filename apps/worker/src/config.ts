import { z } from 'zod';

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');
const list = z.string().transform((v) =>
  v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);

/** 12-factor configuration, validated at startup so a typo fails fast with a clear message. */
export const WorkerConfigSchema = z.object({
  WORKER_DATABASE_URL: z.string().url(),
  WORKER_METRICS_PORT: z.coerce.number().int().default(9464),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(200).default(10),
  WORKER_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(10),
  WORKER_ID: z.string().optional(),
  FF_LEASE_SECONDS: z.coerce.number().int().min(2).default(60),
  FF_HEARTBEAT_SECONDS: z.coerce.number().min(0.5).default(20),
  FF_REAPER_SECONDS: z.coerce.number().min(0.5).default(15),
  FF_POLL_MS: z.coerce.number().int().min(1).default(250),
  FF_SCHEDULER: bool.default('true'),
  FF_DEV_CLOCK: bool.default('false'),
  FF_WORKFLOW_ENV: list.default('HRMS_URL'),
  FF_HTTP_ALLOWED_HOSTS: list.default('localhost,127.0.0.1'),
  EMAIL_TRANSPORT: z.enum(['mailpit', 'log']).default('log'),
  MAILPIT_URL: z.string().url().default('http://localhost:8025'),
  EMAIL_FROM: z.string().default('flowforge@example.com'),
  AI_MODE: z.enum(['recorded', 'record', 'live']).default('recorded'),
  AI_BASE_URL: z.string().url().default('https://api.groq.com/openai/v1'),
  AI_API_KEY: z.string().default(''),
  AI_MODEL: z.string().default('llama-3.3-70b-versatile'),
  AI_FIXTURES_DIR: z.string().optional(),
  FILES_DIR: z.string().default('./.data/files'),
  LOG_LEVEL: z.string().default('info'),
});
export type WorkerConfig = z.infer<typeof WorkerConfigSchema>;

export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const parsed = WorkerConfigSchema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`invalid worker configuration:\n${msg}`);
  }
  return parsed.data;
}
