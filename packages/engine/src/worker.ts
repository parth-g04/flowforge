import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { JsonLogicError, type WorkflowDefinition } from '@flowforge/dsl';
import { withSystemTx, withTenantTx, type Pool, type Tx } from './db.ts';
import { backoffMs, withInstanceTx, type Engine, type InstanceState } from './engine.ts';
import type { StepHandler } from './handlers/types.ts';
import { silentLog, type Log } from './logger.ts';
import type { EngineMetrics } from './metrics.ts';
import { PermanentError, type TaskRow } from './types.ts';

export interface WorkerOptions {
  pool: Pool;
  engine: Engine;
  handlers: Record<string, StepHandler>;
  workerId?: string;
  /** Max tasks executing at once in this process. */
  concurrency?: number;
  /** Max tasks claimed per query. */
  batchSize?: number;
  leaseSeconds?: number;
  heartbeatSeconds?: number;
  pollMs?: number;
  log?: Log;
  metrics?: EngineMetrics;
  /** Test hook, runs after the handler and before the commit (e.g. to simulate a crash there). */
  beforeCommit?: (task: TaskRow) => Promise<void>;
}

class LeaseLostError extends Error {}

export function defaultWorkerId(): string {
  return `${hostname()}-${process.pid}-${randomBytes(2).toString('hex')}`;
}

/**
 * The worker loop (ARCHITECTURE.md §4):
 *  claim (SKIP LOCKED + lease) -> run handler with heartbeats -> commit result, history and next
 *  tasks in ONE transaction after verifying we still own the task.
 * A worker that dies at any point leaves either nothing committed (task is re-run after the lease
 * expires, with the same idempotency key) or everything committed.
 */
export class Worker {
  readonly id: string;
  private readonly o: Required<Omit<WorkerOptions, 'beforeCommit' | 'metrics' | 'workerId'>> &
    Pick<WorkerOptions, 'beforeCommit' | 'metrics'>;
  private readonly inflight = new Set<Promise<void>>();
  private stopping = false;
  private loopPromise: Promise<void> | undefined;
  private wake: (() => void) | undefined;

  constructor(opts: WorkerOptions) {
    this.id = opts.workerId ?? defaultWorkerId();
    this.o = {
      pool: opts.pool,
      engine: opts.engine,
      handlers: opts.handlers,
      concurrency: opts.concurrency ?? 10,
      batchSize: opts.batchSize ?? 10,
      leaseSeconds: opts.leaseSeconds ?? 60,
      heartbeatSeconds: opts.heartbeatSeconds ?? 20,
      pollMs: opts.pollMs ?? 250,
      log: (opts.log ?? silentLog).child({ worker_id: this.id }),
      metrics: opts.metrics,
      beforeCommit: opts.beforeCommit,
    };
  }

  private get engine(): Engine {
    return this.o.engine;
  }

  start(): void {
    if (this.loopPromise) return;
    this.stopping = false;
    this.loopPromise = this.loop();
  }

  /** Graceful stop: no new claims, wait for in-flight tasks to commit. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.wake?.();
    await this.loopPromise;
    await Promise.allSettled([...this.inflight]);
    this.loopPromise = undefined;
  }

  /** Claim and fully process one batch (deterministic tests). Returns the number of tasks processed. */
  async runOnce(): Promise<number> {
    const tasks = await this.claim(this.o.batchSize);
    await Promise.all(tasks.map((t) => this.process(t)));
    return tasks.length;
  }

  /** Keep running batches until no task is due. */
  async drain(maxRounds = 1000): Promise<number> {
    let total = 0;
    for (let i = 0; i < maxRounds; i++) {
      const n = await this.runOnce();
      if (n === 0) return total;
      total += n;
    }
    return total;
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      const free = this.o.concurrency - this.inflight.size;
      if (free <= 0) {
        await Promise.race(this.inflight);
        continue;
      }
      let tasks: TaskRow[] = [];
      try {
        tasks = await this.claim(Math.min(this.o.batchSize, free));
      } catch (err) {
        this.o.log.error({ err: (err as Error).message }, 'claim failed');
        await this.sleep(1000);
        continue;
      }
      if (!tasks.length) {
        await this.sleep(this.o.pollMs);
        continue;
      }
      for (const task of tasks) {
        const p: Promise<void> = this.process(task)
          .catch((err: unknown) =>
            this.o.log.error({ err: (err as Error).message, task_id: task.id }, 'task processing failed'),
          )
          .finally(() => {
            this.inflight.delete(p);
            this.wake?.();
          });
        this.inflight.add(p);
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      function done(): void {
        clearTimeout(t);
        resolve();
      }
      this.wake = done;
    });
  }

  /** SELECT ... FOR UPDATE SKIP LOCKED + lease, via the queue_role function (cross-tenant). */
  async claim(limit: number): Promise<TaskRow[]> {
    const now = this.engine.clock.now();
    const rows = await withSystemTx(this.o.pool, (tx) =>
      tx.query<TaskRow>('SELECT * FROM ff_claim_tasks($1, $2, $3, $4)', [this.id, limit, now, this.o.leaseSeconds]),
    );
    if (rows.length) this.o.metrics?.tasksClaimed.inc(rows.length);
    return rows;
  }

  /** Execute one claimed task end-to-end. */
  async process(task: TaskRow): Promise<void> {
    const log = this.o.log.child({
      task_id: task.id,
      instance_id: task.instance_id,
      step_id: task.step_id,
      kind: task.kind,
      attempt: task.attempt,
    });
    if (task.kind === 'JOIN') {
      await this.commit(task, log, async (tx) => {
        const st = await this.engine.loadInstance(tx, task.instance_id, true);
        const def = await this.engine.definitionFor(tx, st);
        await this.engine.processJoin(tx, st, def, task.step_id, String(task.payload.branch), {
          taskId: task.id,
          workerId: this.id,
          idempotencyKey: task.idempotency_key,
          attempt: task.attempt,
        });
        await this.markDone(tx, task);
        await this.engine.save(tx, st);
      });
      return;
    }

    const snapshot = await withTenantTx(this.o.pool, task.tenant_id, async (tx) => {
      const st = await this.engine.loadInstance(tx, task.instance_id);
      const def = await this.engine.definitionFor(tx, st);
      return { st, def };
    });
    const { st, def } = snapshot;
    const step = def.steps[task.step_id];
    const isSystem = typeof task.payload.system === 'string';
    if (!step || !this.isStillWanted(task, st, isSystem)) {
      await this.commit(task, log, async (tx) => this.discard(tx, task, 'instance no longer needs this task'));
      return;
    }

    const handler = isSystem ? this.o.handlers.email : this.o.handlers[step.type];
    if (!handler) {
      await this.commitFailure(task, log, new PermanentError(`no handler for step type ${step.type}`), def);
      return;
    }

    // Heartbeat keeps the lease alive for long handlers; losing it aborts the handler.
    const abort = new AbortController();
    let leaseLost = false;
    const heartbeat = setInterval(() => {
      this.heartbeat(task)
        .then((ok) => {
          if (!ok) {
            leaseLost = true;
            abort.abort(new Error('lease lost'));
          }
        })
        .catch((err: unknown) => log.warn({ err: (err as Error).message }, 'heartbeat failed'));
    }, this.o.heartbeatSeconds * 1000);

    const startedAt = this.engine.clock.now();
    const stopTimer = this.o.metrics?.taskDuration.startTimer({ step_type: isSystem ? 'system' : step.type });
    let result: Awaited<ReturnType<StepHandler>> | undefined;
    let failure: unknown;
    try {
      result = await handler({
        tenantId: task.tenant_id,
        instanceId: task.instance_id,
        stepId: task.step_id,
        step,
        definition: def,
        data: st.evalContext(),
        idempotencyKey: task.idempotency_key,
        attempt: task.attempt,
        payload: task.payload,
        signal: abort.signal,
        clock: this.engine.clock,
        log,
        pool: this.o.pool,
      });
    } catch (err) {
      failure = err;
    } finally {
      clearInterval(heartbeat);
      stopTimer?.();
    }

    if (this.o.beforeCommit) await this.o.beforeCommit(task);
    if (leaseLost) {
      this.o.metrics?.leaseLost.inc();
      log.warn({}, 'lease lost during execution; result dropped (task will be re-run with the same idempotency key)');
      return;
    }
    if (failure !== undefined) {
      await this.commitFailure(task, log, failure, def);
      return;
    }
    const ok = result as NonNullable<typeof result>;
    await this.commit(task, log, async (tx) => {
      const cur = await this.engine.loadInstance(tx, task.instance_id);
      const curDef = await this.engine.definitionFor(tx, cur);
      if (isSystem) {
        await this.engine.recordExecution(tx, cur, task.step_id, 'system', 'SUCCEEDED', {
          kind: 'SYSTEM',
          input: ok.input,
          output: ok.output,
          taskId: task.id,
          workerId: this.id,
          idempotencyKey: task.idempotency_key,
          attempt: task.attempt,
          startedAt,
        });
        await this.markDone(tx, task);
        return;
      }
      if (!this.isStillWanted(task, cur, false)) {
        await this.discard(tx, task, 'instance moved on while the task ran');
        return;
      }
      const stepResult = {
        kind: task.kind,
        input: ok.input,
        output: ok.output,
        taskId: task.id,
        workerId: this.id,
        idempotencyKey: task.idempotency_key,
        attempt: task.attempt,
        startedAt,
      } as const;
      if (task.kind === 'COMPENSATE') await this.engine.completeCompensation(tx, cur, curDef, task.step_id, stepResult);
      else await this.engine.completeStep(tx, cur, curDef, task.step_id, stepResult);
      await this.markDone(tx, task);
      await this.engine.save(tx, cur);
    });
  }

  private isStillWanted(task: TaskRow, st: InstanceState, isSystem: boolean): boolean {
    if (isSystem) return true;
    if (task.kind === 'COMPENSATE')
      return st.row.status === 'COMPENSATING' && st.ctx.compensation?.current?.compensate === task.step_id;
    return st.active && st.row.current_steps.includes(task.step_id);
  }

  private async commitFailure(task: TaskRow, log: Log, err: unknown, def: WorkflowDefinition): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    const permanent = err instanceof PermanentError || err instanceof JsonLogicError;
    const canRetry = !permanent && task.attempt < task.max_attempts;
    const step = def.steps[task.step_id];
    await this.commit(task, log, async (tx) => {
      const st = await this.engine.loadInstance(tx, task.instance_id);
      await this.engine.definitionFor(tx, st);
      const isSystem = typeof task.payload.system === 'string';
      if (canRetry) {
        const policy = step && 'retry' in step ? step.retry : undefined;
        const delay = backoffMs(policy, task.attempt, this.engine.random);
        const runAfter = new Date(this.engine.clock.now().getTime() + delay);
        await this.engine.recordExecution(
          tx,
          st,
          task.step_id,
          isSystem ? 'system' : (step?.type ?? 'unknown'),
          'RETRYING',
          {
            kind: isSystem ? 'SYSTEM' : task.kind,
            error: message,
            taskId: task.id,
            workerId: this.id,
            idempotencyKey: task.idempotency_key,
            attempt: task.attempt,
          },
        );
        await tx.exec(
          `UPDATE tasks SET status = 'READY', attempt = attempt + 1, run_after = $2, locked_by = NULL, locked_until = NULL,
                  last_error = $3, updated_at = $4 WHERE id = $1`,
          [task.id, runAfter, message.slice(0, 2000), this.engine.clock.now()],
        );
        tx.afterCommit(() => this.o.metrics?.taskRetries.inc());
        log.warn({ err: message, retry_in_ms: delay }, 'step failed; retry scheduled');
        return;
      }
      await tx.exec(
        `UPDATE tasks SET status = 'FAILED', last_error = $2, locked_until = NULL, updated_at = $3 WHERE id = $1`,
        [task.id, message.slice(0, 2000), this.engine.clock.now()],
      );
      log.error({ err: message }, 'step failed permanently');
      if (isSystem || !this.isStillWanted(task, st, false)) return;
      const curDef = await this.engine.definitionFor(tx, st);
      await this.engine.failStep(tx, st, curDef, task.step_id, message, {
        kind: task.kind,
        taskId: task.id,
        workerId: this.id,
        idempotencyKey: task.idempotency_key,
        attempt: task.attempt,
      });
      await this.engine.save(tx, st);
    });
  }

  /** Commit wrapper: verifies ownership (locked_by = me AND RUNNING) inside the same transaction. */
  private async commit(task: TaskRow, log: Log, fn: (tx: Tx) => Promise<void>): Promise<void> {
    try {
      await withInstanceTx(this.o.pool, task.tenant_id, async (tx) => {
        const owned = await tx.maybeOne<{ id: string }>(
          `SELECT id FROM tasks WHERE id = $1 AND locked_by = $2 AND status = 'RUNNING' FOR UPDATE`,
          [task.id, this.id],
        );
        if (!owned) throw new LeaseLostError('task is no longer owned by this worker');
        await fn(tx);
      });
    } catch (err) {
      if (err instanceof LeaseLostError) {
        this.o.metrics?.leaseLost.inc();
        log.warn({}, 'commit skipped: lease was taken over by another worker');
        return;
      }
      throw err;
    }
  }

  private async discard(tx: Tx, task: TaskRow, reason: string): Promise<void> {
    await tx.exec(
      `UPDATE tasks SET status = 'DONE', last_error = $2, locked_until = NULL, updated_at = $3 WHERE id = $1`,
      [task.id, reason, this.engine.clock.now()],
    );
  }

  private async markDone(tx: Tx, task: TaskRow): Promise<void> {
    await tx.exec(`UPDATE tasks SET status = 'DONE', locked_until = NULL, updated_at = $2 WHERE id = $1`, [
      task.id,
      this.engine.clock.now(),
    ]);
  }

  /** Extend the lease; false means another worker owns the task now. */
  private async heartbeat(task: TaskRow): Promise<boolean> {
    const now = this.engine.clock.now();
    const n = await withTenantTx(this.o.pool, task.tenant_id, (tx) =>
      tx.exec(
        `UPDATE tasks SET locked_until = $3::timestamptz + make_interval(secs => $4), updated_at = $3
          WHERE id = $1 AND locked_by = $2 AND status = 'RUNNING'`,
        [task.id, this.id, now, this.o.leaseSeconds],
      ),
    );
    return n === 1;
  }
}
