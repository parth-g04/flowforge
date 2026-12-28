import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeHrms, type FakeHrms } from '@flowforge/fake-hrms';
import {
  Engine,
  ManualClock,
  MemoryEmailTransport,
  RecordedAiClient,
  Scheduler,
  Worker,
  createEngineMetrics,
  createHandlers,
  getPublishedDefinition,
  withInstanceTx,
  withTenantTx,
  type Clock,
  type EngineMetrics,
  type InstanceRow,
  type StepHandler,
  type WorkerOptions,
} from '@flowforge/engine';
import { createTestDb, type TestDb } from '../../../tests/support/db.ts';
import { publishDefinition, seedTenant, type SeededTenant } from '../../../tests/support/fixtures.ts';

export const AI_FIXTURES = fileURLToPath(new URL('../fixtures/ai', import.meta.url));

/** Deterministic PRNG (mulberry32) for jitter. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface StepExecutionRow {
  id: string;
  task_id: string | null;
  step_id: string;
  step_type: string;
  kind: string;
  attempt: number;
  status: string;
  error: string | null;
  idempotency_key: string | null;
  worker_id: string | null;
  output: unknown;
}

export interface Harness {
  db: TestDb;
  tenant: SeededTenant;
  clock: Clock;
  manual: ManualClock | undefined;
  engine: Engine;
  metrics: EngineMetrics;
  hrms: FakeHrms;
  hrmsUrl: string;
  email: MemoryEmailTransport;
  filesDir: string;
  handlers: Record<string, StepHandler>;
  worker(id?: string, opts?: Partial<WorkerOptions>): Worker;
  scheduler(id?: string): Scheduler;
  publish(def: unknown, version?: number): Promise<string>;
  start(key: string, input: Record<string, unknown>, by?: string): Promise<string>;
  instance(id: string): Promise<InstanceRow>;
  executions(id: string): Promise<StepExecutionRow[]>;
  humanTasks(id: string): Promise<
    {
      id: string;
      step_id: string;
      status: string;
      assignee_user_id: string | null;
      assignee_role: string | null;
      escalation_level: number;
      form: unknown;
    }[]
  >;
  /** Run workers + scheduler rounds until nothing is due (ManualClock only moves when told). */
  settle(rounds?: number): Promise<void>;
  close(): Promise<void>;
}

export async function createHarness(opts: { realClock?: boolean; seed?: number } = {}): Promise<Harness> {
  const db = await createTestDb();
  const tenant = await seedTenant(db.app, db.admin, 'acme');
  const hrms = createFakeHrms();
  const hrmsUrl = await hrms.listen();
  const manual = opts.realClock ? undefined : new ManualClock();
  const clock: Clock = manual ?? { now: () => new Date() };
  const metrics = createEngineMetrics();
  const engine = new Engine({ clock, random: seeded(opts.seed ?? 7), metrics });
  const email = new MemoryEmailTransport();
  const filesDir = mkdtempSync(join(tmpdir(), 'ff-files-'));
  const handlers = createHandlers({
    env: { HRMS_URL: hrmsUrl },
    allowedHosts: ['127.0.0.1', 'localhost'],
    email,
    ai: new RecordedAiClient(AI_FIXTURES),
    filesDir,
  });
  const workers: Worker[] = [];
  const schedulers: Scheduler[] = [];
  let defaultWorker: Worker | undefined;
  let defaultScheduler: Scheduler | undefined;

  const h: Harness = {
    db,
    tenant,
    clock,
    manual,
    engine,
    metrics,
    hrms,
    hrmsUrl,
    email,
    filesDir,
    handlers,
    worker(id, extra = {}) {
      const w = new Worker({ pool: db.worker, engine, handlers, workerId: id, pollMs: 5, metrics, ...extra });
      workers.push(w);
      return w;
    },
    scheduler(id) {
      const s = new Scheduler({
        pool: db.worker,
        connectionString: db.workerUrl,
        engine,
        id,
        tickMs: 20,
        reaperSeconds: 0,
        metrics,
      });
      schedulers.push(s);
      return s;
    },
    async publish(def, version = 1) {
      return (await publishDefinition(db.app, tenant.id, def, version)).id;
    },
    async start(key, input, by) {
      return withInstanceTx(db.app, tenant.id, async (tx) => {
        const def = await getPublishedDefinition(tx, key);
        return engine.startInstance(tx, def, input, by ?? tenant.users.employee?.id ?? null);
      });
    },
    async instance(id) {
      return withTenantTx(db.app, tenant.id, (tx) =>
        tx.one<InstanceRow>('SELECT * FROM workflow_instances WHERE id = $1', [id]),
      );
    },
    async executions(id) {
      return withTenantTx(db.app, tenant.id, (tx) =>
        tx.query<StepExecutionRow>('SELECT * FROM step_executions WHERE instance_id = $1 ORDER BY id', [id]),
      );
    },
    async humanTasks(id) {
      return withTenantTx(db.app, tenant.id, (tx) =>
        tx.query(
          'SELECT id, step_id, status, assignee_user_id, assignee_role, escalation_level, form FROM human_tasks WHERE instance_id = $1 ORDER BY created_at, id',
          [id],
        ),
      );
    },
    async settle(rounds = 200) {
      defaultWorker ??= h.worker('settle-worker');
      defaultScheduler ??= h.scheduler('settle-scheduler');
      for (let i = 0; i < rounds; i++) {
        const fired = await defaultScheduler.fireDueTimers();
        const ran = await defaultWorker.drain();
        if (!fired && !ran) return;
      }
    },
    async close() {
      await Promise.all(workers.map((w) => w.stop()));
      await Promise.all(schedulers.map((s) => s.stop()));
      await hrms.close();
      await db.close();
    },
  };
  return h;
}

/** Linear definition used by several engine tests. */
export function linearDefinition(): Record<string, unknown> {
  return {
    key: 'linear',
    name: 'Linear',
    start: 'prepare',
    steps: {
      prepare: {
        type: 'set_vars',
        vars: { amount: { '*': [{ var: 'input.days' }, 100] }, who: '$.input.employee_id' },
        next: 'check',
      },
      check: { type: 'condition', expr: { '>': [{ var: 'vars.amount' }, 200] }, next: { true: 'call', false: 'done' } },
      call: {
        type: 'http',
        url: '${env.HRMS_URL}/payments',
        body: { employee_id: '$.vars.who', amount: '$.vars.amount' },
        retry: { max_attempts: 4, initial: 'PT1S' },
        save_as: 'payment',
        next: 'mail',
      },
      mail: { type: 'email', to: '$.input.employee_id', subject: 'Paid ${$.vars.amount}', next: 'done' },
      done: { type: 'end', result: { ok: true } },
    },
  };
}
