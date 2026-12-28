import {
  applyLogic,
  branchMembership,
  idempotencyKey,
  parseDuration,
  resolveTemplate,
  type BranchRef,
  type EvalContext,
  type HumanTaskStep,
  type RetryPolicy,
  type Step,
  type WorkflowDefinition,
} from '@flowforge/dsl';
import { resolveAssignee } from './assignee.ts';
import type { Clock } from './clock.ts';
import { pgErrorCode, withTenantTx, type Pool, type Tx } from './db.ts';
import { getDefinitionById, getPublishedDefinition } from './definitions.ts';
import { silentLog, type Log } from './logger.ts';
import type { EngineMetrics } from './metrics.ts';
import {
  ACTIVE_STATUSES,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  VersionConflictError,
  type CompensationEntry,
  type DefinitionRecord,
  type ExecutionKind,
  type HumanTaskRow,
  type InstanceContext,
  type InstanceRow,
  type InstanceStatus,
  type TaskKind,
} from './types.ts';

/** Step types executed by workers through a handler (everything else is handled in-transaction). */
export const WORKER_STEP_TYPES: ReadonlySet<Step['type']> = new Set([
  'condition',
  'set_vars',
  'http',
  'email',
  'ai_extract',
]);

const DEFAULT_MAX_ATTEMPTS: Partial<Record<Step['type'], number>> = { http: 3, email: 3, ai_extract: 3 };

export interface EngineOptions {
  clock: Clock;
  /** Injected randomness (jitter) so tests are deterministic. */
  random?: () => number;
  log?: Log;
  metrics?: EngineMetrics;
}

/** What a finished execution reports back to the state machine. */
export interface StepResult {
  output: unknown;
  input?: unknown;
  outcome?: string;
  kind: ExecutionKind;
  attempt?: number;
  taskId?: string;
  workerId?: string;
  idempotencyKey?: string;
  startedAt?: Date;
}

/**
 * In-memory copy of a workflow_instances row being changed inside one transaction.
 * `save()` writes it back with an optimistic version check.
 */
export class InstanceState {
  readonly row: InstanceRow;
  private readonly loadedVersion: number;
  constructor(row: InstanceRow) {
    this.row = row;
    this.row.context = { ...row.context, visits: row.context?.visits ?? {}, joins: row.context?.joins ?? {} };
    this.loadedVersion = row.version;
  }
  get id(): string {
    return this.row.id;
  }
  get ctx(): InstanceContext {
    return this.row.context;
  }
  get active(): boolean {
    return ACTIVE_STATUSES.has(this.row.status);
  }
  get expectedVersion(): number {
    return this.loadedVersion;
  }
  evalContext(): EvalContext {
    return { input: this.row.input, vars: this.row.vars, steps: this.row.step_outputs };
  }
  addCurrent(id: string): void {
    this.row.current_steps = [...this.row.current_steps, id];
  }
  removeCurrent(id: string): boolean {
    const idx = this.row.current_steps.indexOf(id);
    if (idx < 0) return false;
    this.row.current_steps = [...this.row.current_steps.slice(0, idx), ...this.row.current_steps.slice(idx + 1)];
    return true;
  }
  bumpVisit(stepId: string): number {
    const visit = (this.ctx.visits[stepId] ?? 0) + 1;
    this.ctx.visits[stepId] = visit;
    return visit;
  }
}

const INSTANCE_COLUMNS = `id, tenant_id, definition_id, status, input, vars, step_outputs, context, current_steps, error,
  started_by, started_at, ended_at, parent_instance_id, parent_step_id, version`;

/** Exponential backoff with "equal jitter": delay in [d/2, d], d = initial * 2^(attempt-1), capped. */
export function backoffMs(policy: RetryPolicy | undefined, attempt: number, random: () => number): number {
  const initial = parseDuration(policy?.initial ?? 'PT1S');
  const cap = parseDuration(policy?.max ?? 'PT5M');
  const raw = policy?.backoff === 'fixed' ? initial : initial * 2 ** Math.max(0, attempt - 1);
  const d = Math.min(cap, raw);
  return Math.round(d / 2 + random() * (d / 2));
}

export function maxAttemptsOf(step: Step): number {
  const retry = 'retry' in step ? step.retry : undefined;
  return retry?.max_attempts ?? DEFAULT_MAX_ATTEMPTS[step.type] ?? 1;
}

/**
 * The workflow state machine. Every method takes the caller's transaction, so a state transition,
 * its history row and the next tasks/timers/human tasks commit atomically (AGENTS.md rule 3).
 */
export class Engine {
  readonly clock: Clock;
  readonly random: () => number;
  readonly log: Log;
  readonly metrics: EngineMetrics | undefined;
  private readonly branchCache = new WeakMap<WorkflowDefinition, Record<string, BranchRef>>();

  constructor(opts: EngineOptions) {
    this.clock = opts.clock;
    this.random = opts.random ?? Math.random;
    this.log = opts.log ?? silentLog;
    this.metrics = opts.metrics;
  }

  // ------------------------------------------------------------------ persistence helpers

  async loadInstance(tx: Tx, id: string, forUpdate = false): Promise<InstanceState> {
    const row = await tx.maybeOne<InstanceRow>(
      `SELECT ${INSTANCE_COLUMNS} FROM workflow_instances WHERE id = $1${forUpdate ? ' FOR UPDATE' : ''}`,
      [id],
    );
    if (!row) throw new NotFoundError(`instance ${id} not found`);
    return new InstanceState(row);
  }

  /** Write the instance back; fails with VersionConflictError if someone else committed first. */
  async save(tx: Tx, st: InstanceState): Promise<void> {
    this.refreshStatus(st);
    const r = st.row;
    const n = await tx.exec(
      `UPDATE workflow_instances
          SET status = $3, vars = $4, step_outputs = $5, context = $6, current_steps = $7, error = $8,
              ended_at = $9, updated_at = $10, version = version + 1
        WHERE id = $1 AND version = $2`,
      [
        r.id,
        st.expectedVersion,
        r.status,
        JSON.stringify(r.vars),
        JSON.stringify(r.step_outputs),
        JSON.stringify(r.context),
        r.current_steps,
        r.error,
        r.ended_at,
        this.clock.now(),
      ],
    );
    if (n !== 1) {
      this.metrics?.commitConflicts.inc(); // counted immediately: the conflict itself is the event
      throw new VersionConflictError(r.id);
    }
  }

  /** RUNNING while any automatic work is outstanding, WAITING when only people/timers can move it. */
  private refreshStatus(st: InstanceState): void {
    if (!st.active) return;
    const def = this.defCache.get(st.row.definition_id);
    const busy = st.row.current_steps.some((id) => {
      if (id.startsWith('join:')) return true;
      const step = def?.steps[id];
      return !step || WORKER_STEP_TYPES.has(step.type);
    });
    st.row.status = busy || st.row.current_steps.length === 0 ? 'RUNNING' : 'WAITING';
  }

  private readonly defCache = new Map<string, WorkflowDefinition>();

  async definitionFor(tx: Tx, st: InstanceState): Promise<WorkflowDefinition> {
    const rec = await getDefinitionById(tx, st.row.definition_id);
    this.defCache.set(rec.id, rec.definition);
    return rec.definition;
  }

  private branchOf(def: WorkflowDefinition, stepId: string): BranchRef | undefined {
    let map = this.branchCache.get(def);
    if (!map) {
      map = branchMembership(def).branchOf;
      this.branchCache.set(def, map);
    }
    return map[stepId];
  }

  async event(tx: Tx, st: InstanceState, type: string, data: Record<string, unknown> = {}): Promise<void> {
    await tx.exec(
      'INSERT INTO instance_events (tenant_id, instance_id, type, data, at) VALUES (ff_current_tenant(), $1, $2, $3, $4)',
      [st.id, type, JSON.stringify(data), this.clock.now()],
    );
  }

  async recordExecution(
    tx: Tx,
    st: InstanceState,
    stepId: string,
    stepType: string,
    status: 'SUCCEEDED' | 'FAILED' | 'RETRYING' | 'SKIPPED',
    r: Partial<StepResult> & { kind: ExecutionKind; error?: string },
  ): Promise<void> {
    const now = this.clock.now();
    await tx.exec(
      `INSERT INTO step_executions (tenant_id, instance_id, task_id, step_id, step_type, kind, attempt, status, input, output,
                                    error, worker_id, idempotency_key, started_at, ended_at)
       VALUES (ff_current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        st.id,
        r.taskId ?? null,
        stepId,
        stepType,
        r.kind,
        r.attempt ?? 1,
        status,
        r.input === undefined ? null : JSON.stringify(r.input),
        r.output === undefined ? null : JSON.stringify(r.output),
        r.error ?? null,
        r.workerId ?? null,
        r.idempotencyKey ?? null,
        r.startedAt ?? now,
        now,
      ],
    );
  }

  async insertTask(
    tx: Tx,
    st: InstanceState,
    stepId: string,
    kind: TaskKind,
    opts: { keyStep?: string; visit: number; maxAttempts: number; payload?: Record<string, unknown>; runAfter?: Date },
  ): Promise<string> {
    const key = await idempotencyKey(st.id, opts.keyStep ?? stepId, kind, opts.visit);
    await tx.exec(
      `INSERT INTO tasks (tenant_id, instance_id, step_id, kind, attempt, max_attempts, status, run_after, idempotency_key, payload)
       VALUES (ff_current_tenant(), $1, $2, $3, 1, $4, 'READY', $5, $6, $7)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        st.id,
        stepId,
        kind,
        opts.maxAttempts,
        opts.runAfter ?? this.clock.now(),
        key,
        JSON.stringify(opts.payload ?? {}),
      ],
    );
    return key;
  }

  // ------------------------------------------------------------------ starting

  /** Create an instance pinned to `definition` and enter its start step. Returns the instance id. */
  async startInstance(
    tx: Tx,
    definition: DefinitionRecord,
    input: Record<string, unknown>,
    startedBy: string | null,
    parent?: { instanceId: string; stepId: string },
  ): Promise<string> {
    const now = this.clock.now();
    const row = await tx.one<InstanceRow>(
      `INSERT INTO workflow_instances (tenant_id, definition_id, status, input, vars, step_outputs, context, current_steps,
                                       started_by, started_at, updated_at, parent_instance_id, parent_step_id, version)
       VALUES (ff_current_tenant(), $1, 'RUNNING', $2, '{}', '{}', $3, '{}', $4, $5, $5, $6, $7, 0)
       RETURNING ${INSTANCE_COLUMNS}`,
      [
        definition.id,
        JSON.stringify(input),
        JSON.stringify({ visits: {}, joins: {} }),
        startedBy,
        now,
        parent?.instanceId ?? null,
        parent?.stepId ?? null,
      ],
    );
    const st = new InstanceState(row);
    this.defCache.set(definition.id, definition.definition);
    await this.event(tx, st, 'instance.started', { definition_key: definition.key, version: definition.version });
    await this.enterStep(tx, st, definition.definition, definition.definition.start);
    await this.save(tx, st);
    return st.id;
  }

  // ------------------------------------------------------------------ entering steps

  /** Make `stepId` current: create its task / human task / timer, or handle it inline. */
  async enterStep(tx: Tx, st: InstanceState, def: WorkflowDefinition, stepId: string, from?: string): Promise<void> {
    if (!st.active) return;
    const step = def.steps[stepId];
    if (!step) throw new Error(`definition has no step ${stepId}`);
    const visit = st.bumpVisit(stepId);
    st.addCurrent(stepId);
    await this.event(tx, st, 'step.entered', { step_id: stepId, type: step.type, visit });

    switch (step.type) {
      case 'end': {
        st.removeCurrent(stepId);
        await this.recordExecution(tx, st, stepId, 'end', 'SUCCEEDED', { kind: 'SYSTEM', output: step.result ?? null });
        if (step.status === 'FAILED') {
          await this.beginCompensation(tx, st, def, 'FAILED', `reached failing end step ${stepId}`);
        } else {
          await this.finish(tx, st, 'COMPLETED', { result: step.result ?? null });
        }
        return;
      }
      case 'parallel': {
        st.removeCurrent(stepId);
        st.ctx.joins[stepId] = { visit, arrived: [], done: false };
        await this.recordExecution(tx, st, stepId, 'parallel', 'SUCCEEDED', {
          kind: 'SYSTEM',
          output: { forked: step.branches },
        });
        for (const branch of step.branches) await this.enterStep(tx, st, def, branch, stepId);
        return;
      }
      case 'human_task':
        await this.createHumanTask(tx, st, def, stepId, step, visit, from);
        return;
      case 'timer': {
        let fireAt: Date;
        if (step.wait) fireAt = new Date(this.clock.now().getTime() + parseDuration(step.wait));
        else {
          const value = applyLogic(step.until, st.evalContext());
          const parsed = typeof value === 'number' ? new Date(value) : new Date(String(value));
          fireAt = Number.isNaN(parsed.getTime()) ? this.clock.now() : parsed;
        }
        await tx.exec(
          `INSERT INTO timers (tenant_id, instance_id, step_id, purpose, fire_at) VALUES (ff_current_tenant(), $1, $2, 'WAIT', $3)`,
          [st.id, stepId, fireAt],
        );
        await this.event(tx, st, 'timer.scheduled', { step_id: stepId, fire_at: fireAt.toISOString() });
        return;
      }
      case 'subworkflow': {
        const child = await getPublishedDefinition(tx, step.definition_key);
        const childInput = (resolveTemplate(step.input ?? {}, st.evalContext()) ?? {}) as Record<string, unknown>;
        const childId = await this.startInstance(tx, child, childInput, st.row.started_by, {
          instanceId: st.id,
          stepId,
        });
        await this.event(tx, st, 'subworkflow.started', { step_id: stepId, child_instance_id: childId });
        return;
      }
      default:
        await this.insertTask(tx, st, stepId, 'EXECUTE', { visit, maxAttempts: maxAttemptsOf(step) });
    }
  }

  private async createHumanTask(
    tx: Tx,
    st: InstanceState,
    def: WorkflowDefinition,
    stepId: string,
    step: HumanTaskStep,
    visit: number,
    from?: string,
  ): Promise<void> {
    const assignee = await resolveAssignee(tx, step.assignee, st.evalContext());
    const now = this.clock.now();
    const dueAt = step.sla ? new Date(now.getTime() + parseDuration(step.sla.after)) : null;
    const form: Record<string, unknown> = { fields: step.form?.fields ?? [] };
    // Manual-entry fallback after a low-confidence AI extraction: prefill with what the model found.
    if (from && def.steps[from]?.type === 'ai_extract') {
      const out = st.row.step_outputs[from]?.output as { extracted?: unknown } | undefined;
      if (out?.extracted && typeof out.extracted === 'object') form.prefill = out.extracted;
    }
    const ht = await tx.one<{ id: string }>(
      `INSERT INTO human_tasks (tenant_id, instance_id, step_id, title, assignee_user_id, assignee_role, form, outcomes, due_at, visit, created_at)
       VALUES (ff_current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [
        st.id,
        stepId,
        step.title ?? step.name ?? stepId,
        assignee.userId,
        assignee.role,
        JSON.stringify(form),
        step.outcomes,
        dueAt,
        visit,
        now,
      ],
    );
    if (dueAt) {
      await tx.exec(
        `INSERT INTO timers (tenant_id, instance_id, step_id, human_task_id, purpose, fire_at) VALUES (ff_current_tenant(), $1, $2, $3, 'SLA', $4)`,
        [st.id, stepId, ht.id, dueAt],
      );
    }
    await this.event(tx, st, 'human_task.created', {
      step_id: stepId,
      human_task_id: ht.id,
      assignee_user_id: assignee.userId,
      assignee_role: assignee.role,
      due_at: dueAt?.toISOString() ?? null,
      ...(assignee.fallback ? { fallback: assignee.fallback } : {}),
    });
  }

  // ------------------------------------------------------------------ completing steps

  /**
   * Record a successful step and move the instance forward: apply outputs to vars, pick the next
   * step (condition result / human outcome / AI fallback / static next) or report a finished
   * parallel branch to its join.
   */
  async completeStep(
    tx: Tx,
    st: InstanceState,
    def: WorkflowDefinition,
    stepId: string,
    result: StepResult,
  ): Promise<void> {
    const step = def.steps[stepId];
    if (!step) throw new Error(`definition has no step ${stepId}`);
    await this.recordExecution(tx, st, stepId, step.type, 'SUCCEEDED', result);
    tx.afterCommit(() => this.metrics?.stepsCompleted.inc({ step_type: step.type }));
    st.row.step_outputs = { ...st.row.step_outputs, [stepId]: { output: result.output ?? null } };

    let next: string | undefined;
    switch (step.type) {
      case 'condition': {
        const truthy = Boolean((result.output as { result?: unknown } | null)?.result);
        next = truthy ? step.next.true : step.next.false;
        break;
      }
      case 'human_task': {
        const outcome = result.outcome ?? '';
        next = step.next[outcome];
        if (step.save_as)
          st.row.vars = { ...st.row.vars, [step.save_as]: (result.output as { data?: unknown })?.data ?? {} };
        break;
      }
      case 'set_vars': {
        const assigned = (result.output as { vars?: Record<string, unknown> } | null)?.vars ?? {};
        st.row.vars = { ...st.row.vars, ...assigned };
        next = step.next;
        break;
      }
      case 'ai_extract': {
        const out = result.output as { low_confidence?: boolean; extracted?: unknown } | null;
        if (out?.low_confidence) next = step.fallback;
        else {
          if (step.save_as) st.row.vars = { ...st.row.vars, [step.save_as]: out?.extracted ?? null };
          next = step.next;
        }
        break;
      }
      case 'http':
      case 'subworkflow':
        if (step.save_as) {
          const out = result.output as { body?: unknown; result?: unknown } | null;
          st.row.vars = {
            ...st.row.vars,
            [step.save_as]: step.type === 'http' ? (out?.body ?? null) : (out?.result ?? null),
          };
        }
        next = step.next;
        break;
      default:
        next = 'next' in step && typeof step.next === 'string' ? step.next : undefined;
    }

    st.removeCurrent(stepId);
    await this.event(tx, st, 'step.completed', {
      step_id: stepId,
      type: step.type,
      outcome: result.outcome ?? null,
      kind: result.kind,
    });

    if (next) {
      await this.enterStep(tx, st, def, next, stepId);
      return;
    }
    const branch = this.branchOf(def, stepId);
    if (!branch) throw new Error(`step ${stepId} has no next step and is not in a parallel branch`);
    const join = st.ctx.joins[branch.parallel];
    const visit = join?.visit ?? 1;
    st.addCurrent(`join:${branch.parallel}`);
    await this.insertTask(tx, st, branch.parallel, 'JOIN', {
      keyStep: `${branch.parallel}/${branch.branch}`,
      visit,
      maxAttempts: 5,
      payload: { branch: branch.branch, visit },
    });
  }

  /**
   * JOIN task: one per finished branch. The caller loaded the instance FOR UPDATE, so concurrent
   * branch arrivals are serialized and counted exactly once.
   */
  async processJoin(
    tx: Tx,
    st: InstanceState,
    def: WorkflowDefinition,
    parallelId: string,
    branchId: string,
    r: Partial<StepResult>,
  ): Promise<void> {
    const p = def.steps[parallelId];
    if (!p || p.type !== 'parallel') throw new Error(`${parallelId} is not a parallel step`);
    st.removeCurrent(`join:${parallelId}`);
    const join = st.ctx.joins[parallelId];
    if (!st.active || !join || join.done || join.arrived.includes(branchId)) {
      await this.recordExecution(tx, st, parallelId, 'parallel', 'SKIPPED', {
        ...r,
        kind: 'JOIN',
        output: { branch: branchId, late: true },
      });
      return;
    }
    join.arrived.push(branchId);
    const complete = p.join === 'any' || join.arrived.length === p.branches.length;
    await this.recordExecution(tx, st, parallelId, 'parallel', 'SUCCEEDED', {
      ...r,
      kind: 'JOIN',
      output: { branch: branchId, arrived: [...join.arrived], complete },
    });
    await this.event(tx, st, 'join.arrived', {
      step_id: parallelId,
      branch: branchId,
      arrived: join.arrived.length,
      of: p.branches.length,
    });
    if (!complete) return;
    join.done = true;
    if (p.join === 'any') {
      const losers = p.branches.filter((b) => b !== branchId);
      await this.cancelBranchWork(tx, st, def, parallelId, losers);
    }
    await this.enterStep(tx, st, def, p.next, parallelId);
  }

  /** join:any — the first branch wins; outstanding work of the other branches is cancelled. */
  private async cancelBranchWork(
    tx: Tx,
    st: InstanceState,
    def: WorkflowDefinition,
    parallelId: string,
    branches: string[],
  ): Promise<void> {
    const steps = Object.keys(def.steps).filter((id) => {
      const ref = this.branchOf(def, id);
      return ref?.parallel === parallelId && branches.includes(ref.branch);
    });
    if (!steps.length) return;
    st.row.current_steps = st.row.current_steps.filter((c) => !steps.includes(c));
    await tx.exec(
      `UPDATE tasks SET status = 'DONE', last_error = 'cancelled: parallel join any', updated_at = $3
        WHERE instance_id = $1 AND step_id = ANY($2) AND status = 'READY'`,
      [st.id, steps, this.clock.now()],
    );
    await tx.exec(
      `UPDATE human_tasks SET status = 'CANCELLED' WHERE instance_id = $1 AND step_id = ANY($2) AND status IN ('OPEN','ESCALATED')`,
      [st.id, steps],
    );
    await tx.exec(`UPDATE timers SET cancelled = true WHERE instance_id = $1 AND step_id = ANY($2) AND NOT fired`, [
      st.id,
      steps,
    ]);
    await this.event(tx, st, 'branches.cancelled', { step_id: parallelId, branches });
  }

  // ------------------------------------------------------------------ failure & compensation

  /** A step failed for good (retries exhausted or permanent error): start the saga rollback. */
  async failStep(
    tx: Tx,
    st: InstanceState,
    def: WorkflowDefinition,
    stepId: string,
    error: string,
    r: Partial<StepResult> & { kind: ExecutionKind },
  ): Promise<void> {
    const step = def.steps[stepId];
    await this.recordExecution(tx, st, stepId, step?.type ?? 'unknown', 'FAILED', { ...r, error });
    await this.event(tx, st, 'step.failed', { step_id: stepId, error });
    if (r.kind === 'COMPENSATE') {
      // A compensation that cannot complete needs a human: stop and surface it loudly.
      st.row.error = `compensation step ${stepId} failed: ${error}`;
      await this.finish(tx, st, 'FAILED', { error: st.row.error });
      return;
    }
    st.removeCurrent(stepId);
    await this.beginCompensation(tx, st, def, 'FAILED', `step ${stepId} failed: ${error}`);
  }

  /**
   * Saga rollback: cancel outstanding work, then run the `compensate` step of every completed step
   * in reverse completion order, one at a time (each COMPENSATE task has its own retries).
   */
  async beginCompensation(
    tx: Tx,
    st: InstanceState,
    def: WorkflowDefinition,
    final: 'FAILED' | 'CANCELLED',
    reason: string,
  ): Promise<void> {
    await this.cancelOutstanding(tx, st);
    const done = await tx.query<{ step_id: string }>(
      `SELECT step_id FROM step_executions WHERE instance_id = $1 AND kind = 'EXECUTE' AND status = 'SUCCEEDED' ORDER BY id DESC`,
      [st.id],
    );
    const pending: CompensationEntry[] = [];
    for (const { step_id } of done) {
      const step = def.steps[step_id];
      if (step && 'compensate' in step && step.compensate) pending.push({ step: step_id, compensate: step.compensate });
    }
    st.row.error = reason;
    st.row.current_steps = [];
    if (!pending.length) {
      await this.finish(tx, st, final, { error: reason });
      return;
    }
    tx.afterCommit(() => this.metrics?.compensations.inc());
    st.row.status = 'COMPENSATING';
    st.ctx.compensation = { pending, current: null, final, reason, sequence: 0 };
    await this.event(tx, st, 'compensation.started', { reason, steps: pending.map((p) => p.compensate) });
    await this.nextCompensation(tx, st, def);
  }

  private async nextCompensation(tx: Tx, st: InstanceState, def: WorkflowDefinition): Promise<void> {
    const comp = st.ctx.compensation;
    if (!comp) return;
    const entry = comp.pending.shift();
    if (!entry) {
      comp.current = null;
      await this.finish(tx, st, comp.final, { error: comp.reason });
      return;
    }
    comp.current = entry;
    comp.sequence += 1;
    const step = def.steps[entry.compensate];
    st.row.current_steps = [entry.compensate];
    await this.insertTask(tx, st, entry.compensate, 'COMPENSATE', {
      keyStep: `${entry.compensate}<-${entry.step}`,
      visit: comp.sequence,
      maxAttempts: step ? Math.max(maxAttemptsOf(step), 5) : 5,
      payload: { for_step: entry.step },
    });
  }

  async completeCompensation(
    tx: Tx,
    st: InstanceState,
    def: WorkflowDefinition,
    stepId: string,
    result: StepResult,
  ): Promise<void> {
    await this.recordExecution(tx, st, stepId, def.steps[stepId]?.type ?? 'unknown', 'SUCCEEDED', result);
    await this.event(tx, st, 'compensation.step_completed', { step_id: stepId });
    await this.nextCompensation(tx, st, def);
  }

  /** Cancel tasks, human tasks and timers that have not started; running tasks are discarded at commit. */
  async cancelOutstanding(tx: Tx, st: InstanceState): Promise<void> {
    const now = this.clock.now();
    await tx.exec(
      `UPDATE tasks SET status = 'DONE', last_error = 'cancelled', updated_at = $2 WHERE instance_id = $1 AND status = 'READY'`,
      [st.id, now],
    );
    await tx.exec(
      `UPDATE human_tasks SET status = 'CANCELLED' WHERE instance_id = $1 AND status IN ('OPEN','ESCALATED')`,
      [st.id],
    );
    await tx.exec(`UPDATE timers SET cancelled = true WHERE instance_id = $1 AND NOT fired AND NOT cancelled`, [st.id]);
    const children = await tx.query<{ id: string }>(
      `SELECT id FROM workflow_instances WHERE parent_instance_id = $1 AND status IN ('RUNNING','WAITING')`,
      [st.id],
    );
    for (const child of children) {
      const cst = await this.loadInstance(tx, child.id, true);
      const cdef = await this.definitionFor(tx, cst);
      await this.beginCompensation(tx, cst, cdef, 'CANCELLED', 'parent instance stopped');
      await this.save(tx, cst);
    }
  }

  /** User cancel: compensates completed work, ends as CANCELLED. */
  async cancelInstance(tx: Tx, st: InstanceState, def: WorkflowDefinition, reason: string): Promise<void> {
    if (!st.active) throw new ConflictError(`instance is ${st.row.status}`);
    await this.event(tx, st, 'instance.cancel_requested', { reason });
    await this.beginCompensation(tx, st, def, 'CANCELLED', reason);
  }

  async finish(
    tx: Tx,
    st: InstanceState,
    status: InstanceStatus,
    extra: { result?: unknown; error?: string },
  ): Promise<void> {
    st.row.status = status;
    st.row.ended_at = this.clock.now();
    st.row.current_steps = [];
    if (extra.result !== undefined) st.ctx.result = extra.result;
    if (status === 'COMPLETED') st.row.error = null;
    else if (extra.error) st.row.error = extra.error;
    await this.event(tx, st, `instance.${status.toLowerCase()}`, extra.error ? { error: extra.error } : {});
    if (st.row.parent_instance_id && st.row.parent_step_id) await this.resumeParent(tx, st, status);
  }

  /** A subworkflow finished: complete (or fail) the waiting step of the parent instance. */
  private async resumeParent(tx: Tx, child: InstanceState, status: InstanceStatus): Promise<void> {
    const parent = await this.loadInstance(tx, child.row.parent_instance_id as string, true);
    const stepId = child.row.parent_step_id as string;
    if (!parent.active || !parent.row.current_steps.includes(stepId)) return;
    const def = await this.definitionFor(tx, parent);
    if (status === 'COMPLETED') {
      await this.completeStep(tx, parent, def, stepId, {
        kind: 'SYSTEM',
        output: { instance_id: child.id, result: child.ctx.result ?? null, vars: child.row.vars },
      });
    } else {
      await this.failStep(tx, parent, def, stepId, `subworkflow ${child.id} ended ${status}`, { kind: 'SYSTEM' });
    }
    await this.save(tx, parent);
  }

  // ------------------------------------------------------------------ human tasks

  /**
   * Decide a human task. Authorization: the assigned user, or anyone holding the assigned role,
   * or a tenant admin. The decision, history row and the next step commit together.
   */
  async decideHumanTask(
    tx: Tx,
    humanTaskId: string,
    actor: { userId: string; roles: string[] },
    outcome: string,
    data: Record<string, unknown>,
    comment?: string,
  ): Promise<{ instanceId: string }> {
    const ht = await tx.maybeOne<HumanTaskRow>('SELECT * FROM human_tasks WHERE id = $1 FOR UPDATE', [humanTaskId]);
    if (!ht) throw new NotFoundError('human task not found');
    const allowed =
      actor.roles.includes('admin') ||
      (ht.assignee_user_id !== null && ht.assignee_user_id === actor.userId) ||
      (ht.assignee_role !== null && actor.roles.includes(ht.assignee_role));
    if (!allowed) throw new ForbiddenError('only the assignee (or assigned role) can decide this task');
    if (ht.status !== 'OPEN' && ht.status !== 'ESCALATED') throw new ConflictError(`task is already ${ht.status}`);
    if (!ht.outcomes.includes(outcome)) throw new BadRequestError(`outcome must be one of ${ht.outcomes.join(', ')}`);
    const cleaned = validateFormData(ht.form.fields ?? [], data);

    const st = await this.loadInstance(tx, ht.instance_id);
    if (!st.active || !st.row.current_steps.includes(ht.step_id))
      throw new ConflictError('instance is no longer waiting for this task');
    const def = await this.definitionFor(tx, st);
    const decision = { data: cleaned, comment: comment ?? null };
    await tx.exec(
      `UPDATE human_tasks SET status = 'DONE', outcome = $2, decision = $3, decided_by = $4, decided_at = $5 WHERE id = $1`,
      [ht.id, outcome, JSON.stringify(decision), actor.userId, this.clock.now()],
    );
    await tx.exec(`UPDATE timers SET cancelled = true WHERE human_task_id = $1 AND NOT fired`, [ht.id]);
    await this.completeStep(tx, st, def, ht.step_id, {
      kind: 'HUMAN',
      outcome,
      output: { outcome, data: cleaned, comment: comment ?? null, decided_by: actor.userId, human_task_id: ht.id },
      startedAt: ht.created_at,
    });
    await this.save(tx, st);
    return { instanceId: st.id };
  }

  // ------------------------------------------------------------------ timers

  /**
   * Fire one due timer inside its tenant transaction. WAIT timers complete their timer step;
   * SLA timers escalate (reassign + notify + audit) or auto-decide the human task.
   */
  async fireTimer(tx: Tx, timerId: string): Promise<'fired' | 'skipped'> {
    const timer = await tx.maybeOne<{
      id: string;
      instance_id: string;
      step_id: string;
      human_task_id: string | null;
      purpose: 'SLA' | 'WAIT';
      fire_at: Date;
    }>(
      `SELECT id, instance_id, step_id, human_task_id, purpose, fire_at FROM timers
        WHERE id = $1 AND NOT fired AND NOT cancelled FOR UPDATE SKIP LOCKED`,
      [timerId],
    );
    if (!timer) return 'skipped';
    const now = this.clock.now();
    if (timer.fire_at.getTime() > now.getTime()) return 'skipped';
    await tx.exec('UPDATE timers SET fired = true, fired_at = $2 WHERE id = $1', [timer.id, now]);
    const st = await this.loadInstance(tx, timer.instance_id);
    if (!st.active || !st.row.current_steps.includes(timer.step_id)) return 'fired';
    const def = await this.definitionFor(tx, st);

    if (timer.purpose === 'WAIT') {
      await this.completeStep(tx, st, def, timer.step_id, {
        kind: 'TIMER',
        output: { fired_at: now.toISOString() },
        startedAt: timer.fire_at,
      });
      await this.save(tx, st);
      return 'fired';
    }

    const step = def.steps[timer.step_id];
    if (!step || step.type !== 'human_task' || !step.sla || !timer.human_task_id) return 'fired';
    const ht = await tx.maybeOne<HumanTaskRow>(
      `SELECT * FROM human_tasks WHERE id = $1 AND status IN ('OPEN','ESCALATED') FOR UPDATE`,
      [timer.human_task_id],
    );
    if (!ht) return 'fired';

    if (step.sla.action === 'auto_outcome' && step.sla.outcome) {
      await tx.exec(
        `UPDATE human_tasks SET status = 'DONE', outcome = $2, decision = $3, decided_at = $4 WHERE id = $1`,
        [ht.id, step.sla.outcome, JSON.stringify({ data: {}, comment: 'auto-decided after SLA breach' }), now],
      );
      await this.audit(tx, null, 'human_task.auto_decided', 'human_task', ht.id, { outcome: step.sla.outcome });
      await this.completeStep(tx, st, def, timer.step_id, {
        kind: 'TIMER',
        outcome: step.sla.outcome,
        output: { outcome: step.sla.outcome, data: {}, auto: true },
      });
      await this.save(tx, st);
      return 'fired';
    }

    const target = await resolveAssignee(tx, step.sla.to ?? { role: 'admin' }, st.evalContext());
    await tx.exec(
      `UPDATE human_tasks SET status = 'ESCALATED', assignee_user_id = $2, assignee_role = $3, escalation_level = escalation_level + 1 WHERE id = $1`,
      [ht.id, target.userId, target.role],
    );
    tx.afterCommit(() => this.metrics?.slaEscalations.inc());
    await this.audit(tx, null, 'human_task.escalated', 'human_task', ht.id, {
      from: { user: ht.assignee_user_id, role: ht.assignee_role },
      to: { user: target.userId, role: target.role },
      sla: step.sla.after,
    });
    await this.event(tx, st, 'human_task.escalated', {
      step_id: timer.step_id,
      human_task_id: ht.id,
      to_user: target.userId,
      to_role: target.role,
    });
    // Notification is an external side effect => a task with its own idempotency key.
    await this.insertTask(tx, st, timer.step_id, 'EXECUTE', {
      keyStep: `${timer.step_id}#escalation`,
      visit: ht.escalation_level + 1,
      maxAttempts: 3,
      payload: {
        system: 'notify_escalation',
        human_task_id: ht.id,
        user_id: target.userId,
        role: target.role,
        title: ht.title,
      },
    });
    await this.save(tx, st);
    return 'fired';
  }

  async audit(
    tx: Tx,
    actorId: string | null,
    action: string,
    entity: string,
    entityId: string | null,
    details: Record<string, unknown> = {},
  ): Promise<void> {
    await tx.exec(
      'INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id, details, at) VALUES (ff_current_tenant(), $1, $2, $3, $4, $5, $6)',
      [actorId, action, entity, entityId, JSON.stringify(details), this.clock.now()],
    );
  }
}

/** Validate & coerce human-task form data against the step's form fields (unknown fields rejected). */
export function validateFormData(
  fields: { name: string; type: string; required?: boolean; options?: string[] }[],
  data: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const problems: string[] = [];
  const byName = new Map(fields.map((f) => [f.name, f]));
  for (const key of Object.keys(data)) if (!byName.has(key)) problems.push(`${key}: unknown field`);
  for (const f of fields) {
    const v = data[f.name];
    if (v === undefined || v === null || v === '') {
      if (f.required) problems.push(`${f.name}: is required`);
      continue;
    }
    if (f.type === 'number') {
      const n = typeof v === 'number' ? v : Number(v);
      if (!Number.isFinite(n)) problems.push(`${f.name}: must be a number`);
      else out[f.name] = n;
    } else if (f.type === 'boolean') {
      if (typeof v !== 'boolean') problems.push(`${f.name}: must be true/false`);
      else out[f.name] = v;
    } else if (typeof v !== 'string') {
      problems.push(`${f.name}: must be text`);
    } else if (f.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
      problems.push(`${f.name}: must be YYYY-MM-DD`);
    } else if (f.type === 'select' && f.options && !f.options.includes(v)) {
      problems.push(`${f.name}: must be one of ${f.options.join(', ')}`);
    } else {
      out[f.name] = v.slice(0, 5000);
    }
  }
  if (problems.length) throw new BadRequestError('invalid form data', problems);
  return out;
}

const RETRYABLE_PG = new Set(['40001', '40P01']);

/**
 * Run an instance-changing transaction, retrying when the optimistic version check lost a race
 * (or Postgres reports a serialization failure / deadlock). Safe because the whole transaction is
 * rolled back and recomputed from fresh state.
 */
export async function withInstanceTx<T>(
  pool: Pool,
  tenantId: string,
  fn: (tx: Tx) => Promise<T>,
  maxTries = 20,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await withTenantTx(pool, tenantId, fn);
    } catch (err) {
      const retry = err instanceof VersionConflictError || RETRYABLE_PG.has(pgErrorCode(err) ?? '');
      if (!retry || attempt >= maxTries) throw err;
      await new Promise((r) => setTimeout(r, Math.min(200, 2 ** attempt) * Math.random()));
    }
  }
}
