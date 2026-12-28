import type { EvalContext, Step, WorkflowDefinition } from '@flowforge/dsl';
import type { Clock } from '../clock.ts';
import type { Pool } from '../db.ts';
import type { Log } from '../logger.ts';

/** Everything a step handler may use. Handlers never touch workflow state directly. */
export interface HandlerContext {
  tenantId: string;
  instanceId: string;
  stepId: string;
  step: Step;
  definition: WorkflowDefinition;
  data: EvalContext;
  /** Attempt-independent key; MUST be forwarded to external systems (AGENTS.md rule 4). */
  idempotencyKey: string;
  attempt: number;
  payload: Record<string, unknown>;
  signal: AbortSignal;
  clock: Clock;
  log: Log;
  pool: Pool;
}

export interface HandlerResult {
  /** Resolved request (stored in history for debugging). */
  input?: unknown;
  output: unknown;
}

export type StepHandler = (ctx: HandlerContext) => Promise<HandlerResult>;
