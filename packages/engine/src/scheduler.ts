import pg from 'pg';
import { withSystemTx, type Pool } from './db.ts';
import { withInstanceTx, type Engine } from './engine.ts';
import { silentLog, type Log } from './logger.ts';
import type { EngineMetrics } from './metrics.ts';

/** Arbitrary but fixed advisory-lock key: "only one scheduler leader per database". */
export const SCHEDULER_LOCK_KEY = 4_242_001;

export interface SchedulerOptions {
  /** Pool for timer/reaper transactions (worker role: app_user + queue_role). */
  pool: Pool;
  /** Connection string for the dedicated session that holds the advisory lock. */
  connectionString: string;
  engine: Engine;
  id?: string;
  tickMs?: number;
  reaperSeconds?: number;
  statsSeconds?: number;
  log?: Log;
  metrics?: EngineMetrics;
}

/**
 * Durable timers + lease reaper, run by exactly one leader (pg_try_advisory_lock on a dedicated
 * session). If the leader process dies, Postgres releases the session lock and another worker's
 * scheduler takes over on its next tick — timers are rows, so nothing is lost.
 */
export class Scheduler {
  readonly id: string;
  private readonly o: SchedulerOptions & { tickMs: number; reaperSeconds: number; statsSeconds: number; log: Log };
  private lockClient: pg.Client | undefined;
  private leader = false;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private lastReapMs = 0;
  private lastStatsMs = 0;
  private ticking: Promise<void> | undefined;

  constructor(opts: SchedulerOptions) {
    this.id = opts.id ?? `scheduler-${process.pid}`;
    this.o = {
      ...opts,
      tickMs: opts.tickMs ?? 1000,
      reaperSeconds: opts.reaperSeconds ?? 15,
      statsSeconds: opts.statsSeconds ?? 5,
      log: (opts.log ?? silentLog).child({ scheduler_id: opts.id ?? `scheduler-${process.pid}` }),
    };
  }

  get isLeader(): boolean {
    return this.leader;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = (): void => {
      if (!this.running) return;
      this.ticking = this.tick()
        .then(() => undefined)
        .catch((err: unknown) => this.o.log.error({ err: (err as Error).message }, 'scheduler tick failed'))
        .finally(() => {
          if (this.running) this.timer = setTimeout(loop, this.o.tickMs);
        });
    };
    loop();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    await this.ticking;
    await this.resign();
  }

  /** Give up leadership (graceful shutdown); a crash releases it implicitly. */
  async resign(): Promise<void> {
    const client = this.lockClient;
    this.lockClient = undefined;
    this.leader = false;
    if (client) {
      await client.query('SELECT pg_advisory_unlock($1)', [SCHEDULER_LOCK_KEY]).catch(() => undefined);
      await client.end().catch(() => undefined);
    }
  }

  /** Try to become (or verify we still are) the leader. */
  async ensureLeadership(): Promise<boolean> {
    if (this.leader && this.lockClient) {
      try {
        await this.lockClient.query('SELECT 1', []);
        return true;
      } catch {
        this.leader = false;
        this.lockClient = undefined;
      }
    }
    if (!this.lockClient) {
      const client = new pg.Client({
        connectionString: this.o.connectionString,
        application_name: `flowforge-${this.id}`,
      });
      client.on('error', () => {
        this.leader = false;
        this.lockClient = undefined;
      });
      await client.connect();
      this.lockClient = client;
    }
    const res = await this.lockClient.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [
      SCHEDULER_LOCK_KEY,
    ]);
    const ok = res.rows[0]?.ok === true;
    if (ok && !this.leader) this.o.log.info({}, 'became scheduler leader');
    this.leader = ok;
    return ok;
  }

  /** One scheduling round: fire due timers, reap expired leases, refresh gauges. */
  async tick(): Promise<{ fired: number; reaped: number }> {
    if (!(await this.ensureLeadership())) return { fired: 0, reaped: 0 };
    const fired = await this.fireDueTimers();
    let reaped = 0;
    const nowMs = Date.now();
    if (nowMs - this.lastReapMs >= this.o.reaperSeconds * 1000) {
      this.lastReapMs = nowMs;
      reaped = await this.reap();
    }
    if (this.o.metrics && nowMs - this.lastStatsMs >= this.o.statsSeconds * 1000) {
      this.lastStatsMs = nowMs;
      await this.refreshGauges();
    }
    return { fired, reaped };
  }

  async fireDueTimers(limit = 100): Promise<number> {
    const engine = this.o.engine;
    const due = await withSystemTx(this.o.pool, (tx) =>
      tx.query<{ id: string; tenant_id: string }>('SELECT * FROM ff_due_timers($1, $2)', [engine.clock.now(), limit]),
    );
    let fired = 0;
    for (const t of due) {
      const res = await withInstanceTx(this.o.pool, t.tenant_id, (tx) => engine.fireTimer(tx, t.id));
      if (res === 'fired') fired++;
    }
    if (fired) this.o.log.info({ fired }, 'timers fired');
    return fired;
  }

  /** Expired leases -> READY (attempt and idempotency key unchanged). */
  async reap(): Promise<number> {
    const rows = await withSystemTx(this.o.pool, (tx) =>
      tx.query<{ id: string; locked_by: string }>('SELECT * FROM ff_reap_expired_leases($1)', [
        this.o.engine.clock.now(),
      ]),
    );
    if (rows.length)
      this.o.log.warn(
        { reaped: rows.length, from: [...new Set(rows.map((r) => r.locked_by))] },
        'reaped expired leases',
      );
    return rows.length;
  }

  async refreshGauges(): Promise<void> {
    const m = this.o.metrics;
    if (!m) return;
    const now = this.o.engine.clock.now();
    const [stats, counts] = await withSystemTx(
      this.o.pool,
      async (tx) =>
        [
          await tx.one<{ ready: string; running: string; lag_seconds: number }>('SELECT * FROM ff_queue_stats($1)', [
            now,
          ]),
          await tx.query<{ status: string; n: string }>('SELECT * FROM ff_instance_counts()', []),
        ] as const,
    );
    m.queueDepth.set(Number(stats.ready));
    m.queueLag.set(stats.lag_seconds);
    for (const s of ['RUNNING', 'WAITING', 'COMPLETED', 'FAILED', 'COMPENSATING', 'CANCELLED']) {
      m.instances.set({ status: s }, Number(counts.find((c) => c.status === s)?.n ?? 0));
    }
  }
}
